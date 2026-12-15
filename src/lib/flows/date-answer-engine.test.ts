// The Date answer in the engine (V1 P3 row 11): taps, what is stored, the polite re-ask with
// max_attempts, the calendar while it is not Ready, and an old date step left as it was.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeTables } from "./fake-db.test-helper";

const h = vi.hoisted(() => ({
  dispatches: new Map<string, Promise<unknown>>(),
  tables: {} as Record<string, Record<string, unknown>[]>,
  settings: { timezone: "Asia/Kolkata", working_hours: {} as Record<string, unknown> },
  calendarForm: null as string | null,
  sendText: vi.fn<(args: { text: string }) => Promise<{ whatsapp_message_id: string }>>(async () => ({ whatsapp_message_id: "wamid.text" })),
  sendButtons: vi.fn<(args: { bodyText: string; buttons: Array<{ id: string; title: string }> }) => Promise<{ whatsapp_message_id: string }>>(async () => ({ whatsapp_message_id: "wamid.buttons" })),
  sendForm: vi.fn<(args: Record<string, unknown>) => Promise<{ whatsappMessageId: string; messageId: string | null }>>(async () => ({ whatsappMessageId: "wamid.form", messageId: null })),
  calendarLookups: [] as Array<[string, string]>,
}));

vi.mock("@/lib/whatsapp/bot-pause", () => ({ botRepliesPaused: async () => false }));
vi.mock("@/lib/jobs/dispatch", () => ({
  dispatchOnce: async (_a: string, key: string, send: () => Promise<unknown>) => {
    if (!h.dispatches.has(key)) h.dispatches.set(key, send());
    return h.dispatches.get(key);
  },
}));
vi.mock("@/lib/jobs/queue", () => ({ enqueueJob: async (_t: string, _p: unknown, o: { dedupeKey: string }) => o.dedupeKey }));
vi.mock("./admin-client", async () => {
  const { createFakeDb } = await import("./fake-db.test-helper");
  return { databaseAdmin: () => createFakeDb(h.tables as FakeTables) };
});
vi.mock("./meta-send", () => ({
  engineSendText: h.sendText,
  engineSendMedia: vi.fn(async () => ({ whatsapp_message_id: "wamid.media" })),
  engineSendInteractiveButtons: h.sendButtons,
  engineSendInteractiveList: vi.fn(async () => ({ whatsapp_message_id: "wamid.list" })),
}));
// The business's zone and working hours, read under withTenant in the real engine.
vi.mock("@/lib/inbox/inbox-settings", () => ({ readInboxSettings: async () => h.settings }));
vi.mock("@/lib/whatsapp/forms/date-calendar", () => ({
  DATE_PICKER_FIELD: "date",
  readyCalendarForm: async (accountId: string, conversationId: string) => {
    h.calendarLookups.push([accountId, conversationId]);
    return h.calendarForm;
  },
}));
vi.mock("@/lib/whatsapp/forms/send", () => ({
  sendForm: h.sendForm,
  FormSendError: class FormSendError extends Error { constructor(readonly code: string) { super(code); } },
}));
vi.mock("@/lib/db/tenant", () => ({ withTenant: (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock("@/lib/db/prisma", async (original) => ({
  ...(await original<typeof import("@/lib/db/prisma")>()),
  getWorkerPrisma: () => ({}),
}));

import { dispatchInboundToFlows } from "./engine";
import { DATE_ANSWER_DEFAULTS, DATE_REPLY_IDS } from "./date-answer";
import type { ParsedInbound } from "./types";

type Node = { node_key: string; node_type: string; config: Record<string, unknown> };

const nodes = (config: Record<string, unknown>): Node[] => [
  { node_key: "start", node_type: "start", config: { next_node_key: "ask" } },
  { node_key: "ask", node_type: "collect_input", config: { prompt_text: "Which day?", var_key: "date", validation: "date", next_node_key: "ok", ...config } },
  { node_key: "ok", node_type: "send_message", config: { text: "See you {{vars.date_text}} ({{vars.date}})", next_node_key: "done" } },
  { node_key: "out", node_type: "send_message", config: { text: "Let's talk", next_node_key: "done" } },
  { node_key: "done", node_type: "end", config: {} },
];

function setup(config: Record<string, unknown>, atAsk = false) {
  h.tables = {
    flows: [{
      id: "flow-1", account_id: "acct-1", user_id: "u-1", status: "active", trigger_type: "keyword",
      trigger_config: { keywords: ["book"] }, entry_node_id: "start", fallback_policy: { max_reprompts: 1, on_exhaust: "end" },
      created_at: "2026-01-01T00:00:00Z",
    }],
    flow_nodes: nodes(config).map((n) => ({ flow_id: "flow-1", ...n })),
    flow_runs: atAsk ? [{
      id: "run-1", flow_id: "flow-1", account_id: "acct-1", user_id: "u-1", contact_id: "ct-1", conversation_id: "cv-1",
      status: "active", current_node_key: "ask", transition_seq: 0, vars: {}, reprompt_count: 0, started_at: new Date().toISOString(),
      last_advanced_at: new Date().toISOString(), delay_until: null,
    }] : [],
    flow_run_events: [],
    messages: [],
    contacts: [{ id: "ct-1", account_id: "acct-1", blocked_at: null }],
  };
}

const dispatch = (message: ParsedInbound) => dispatchInboundToFlows({
  accountId: "acct-1", userId: "u-1", contactId: "ct-1", conversationId: "cv-1", message, isFirstInboundMessage: false,
});
const text = (t: string, id = `m-${t}`): ParsedInbound => ({ kind: "text", text: t, meta_message_id: id });
const tap = (id: string, title = id): ParsedInbound => ({ kind: "interactive_reply", reply_id: id, reply_title: title, meta_message_id: `m-${id}` });
const form = (answers: Record<string, string>, over: Partial<Extract<ParsedInbound, { kind: "form" }>> = {}): ParsedInbound => ({
  kind: "form", form_id: "form-cal", answers, summary: "Date", trusted: true, flow_run_id: "run-1", node_key: "ask", meta_message_id: `m-form-${Math.random()}`, ...over,
});
const theRun = () => h.tables.flow_runs[0];
const sentTexts = () => h.sendText.mock.calls.map(([args]) => args.text);

beforeEach(() => {
  h.dispatches.clear();
  h.sendText.mockClear();
  h.sendButtons.mockClear();
  h.sendForm.mockClear();
  h.calendarLookups = [];
  h.calendarForm = null;
  h.settings = { timezone: "Asia/Kolkata", working_hours: {} };
  vi.useFakeTimers({ toFake: ["Date"] });
  // 10:00 on Tue 8 Dec 2026 in India.
  vi.setSystemTime(new Date("2026-12-08T04:30:00Z"));
});
afterEach(() => { vi.useRealTimers(); });

describe("Date answer: taps and what is stored", () => {
  it("sends Today, Tomorrow and Pick a date as WhatsApp reply buttons", async () => {
    setup(DATE_ANSWER_DEFAULTS);
    await dispatch(text("book"));
    expect(h.sendButtons).toHaveBeenCalledTimes(1);
    expect(h.sendButtons.mock.calls[0][0]).toMatchObject({ bodyText: "Which day?", buttons: [
      { id: DATE_REPLY_IDS.today, title: "Today" }, { id: DATE_REPLY_IDS.tomorrow, title: "Tomorrow" }, { id: DATE_REPLY_IDS.pick, title: "Pick a date" }] });
  });

  it("keeps a Skip button within WhatsApp's three", async () => {
    setup({ ...DATE_ANSWER_DEFAULTS, skip_label: "Skip", skip_next: "out" });
    await dispatch(text("book"));
    expect(h.sendButtons.mock.calls[0][0].buttons.map((b) => b.title)).toEqual(["Today", "Tomorrow", "Skip"]);
  });

  it("a Tomorrow tap stores the real day as YYYY-MM-DD plus the friendly date", async () => {
    setup(DATE_ANSWER_DEFAULTS, true);
    expect((await dispatch(tap(DATE_REPLY_IDS.tomorrow, "Tomorrow"))).outcome).toBe("completed");
    expect(theRun().vars).toEqual({ date: "2026-12-09", date_text: "Wed, 9 Dec" });
    expect(sentTexts()).toEqual(["See you Wed, 9 Dec (2026-12-09)"]);
  });

  it("'today' is the business's today just after its midnight, while the server's UTC day is still the day before", async () => {
    vi.setSystemTime(new Date("2026-12-07T18:45:00Z"));
    setup(DATE_ANSWER_DEFAULTS, true);
    await dispatch(tap(DATE_REPLY_IDS.today, "Today"));
    expect(theRun().vars).toMatchObject({ date: "2026-12-08" });
  });

  it("a typed day in another language is understood", async () => {
    setup(DATE_ANSWER_DEFAULTS, true);
    await dispatch(text("el próximo viernes"));
    expect(theRun().vars).toEqual({ date: "2026-12-11", date_text: "vie, 11 dic" });
  });
});

describe("Date answer: refused days and attempts", () => {
  const WEEKDAYS_ONLY = Object.fromEntries(["mon", "tue", "wed", "thu", "fri"].map((d) => [d, [{ start: "09:00", end: "18:00" }]]));

  it("re-asks politely with the reason and the next open day, then follows exhausted_next when attempts run out", async () => {
    h.settings = { timezone: "Asia/Kolkata", working_hours: WEEKDAYS_ONLY };
    setup({ ...DATE_ANSWER_DEFAULTS, max_attempts: 2, error_text: "Please send a date", exhausted_next: "out" }, true);
    expect((await dispatch(text("sunday"))).outcome).toBe("fallback_fired");
    // The re-ask keeps the taps under the reason.
    expect(h.sendButtons.mock.calls[0][0]).toMatchObject({ bodyText: "We're closed on Sun, 13 Dec. How about Mon, 14 Dec?" });
    expect(h.sendButtons.mock.calls[0][0].buttons).toHaveLength(3);
    expect(theRun().reprompt_count).toBe(1);
    expect(theRun().vars).toEqual({});
    // Not a date at all: the author's error message.
    expect((await dispatch(text("whenever"))).outcome).toBe("completed");
    expect(sentTexts()).toEqual(["Let's talk"]);
    expect(theRun().vars).toEqual({});
  });

  it("a past day is refused even when it came from the calendar", async () => {
    h.calendarForm = "form-cal";
    setup({ ...DATE_ANSWER_DEFAULTS, max_attempts: 3 }, true);
    expect((await dispatch(form({ date: "2026-12-01" }))).outcome).toBe("fallback_fired");
    expect(h.sendButtons.mock.calls[0][0].bodyText).toBe("That day has already passed. How about Tue, 8 Dec?");
    expect((await dispatch(form({ date: "2026-12-24" }))).outcome).toBe("completed");
    expect(theRun().vars).toEqual({ date: "2026-12-24", date_text: "Thu, 24 Dec" });
  });

  it("a calendar submission for another run or step is not an answer", async () => {
    setup({ ...DATE_ANSWER_DEFAULTS, max_attempts: 3 }, true);
    expect((await dispatch(form({ date: "2026-12-24" }, { flow_run_id: "run-other" }))).outcome).toBe("waiting");
    expect((await dispatch(form({ date: "2026-12-24" }, { trusted: false }))).outcome).toBe("waiting");
    expect(theRun()).toMatchObject({ status: "active", current_node_key: "ask", reprompt_count: 0, vars: {} });
  });
});

describe("Date answer: the calendar", () => {
  it("falls back to typing while the number's calendar is not Ready", async () => {
    h.calendarForm = null;
    setup(DATE_ANSWER_DEFAULTS, true);
    expect((await dispatch(tap(DATE_REPLY_IDS.pick, "Pick a date"))).outcome).toBe("waiting");
    expect(h.sendForm).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual(["Type the date, for example 24/12."]);
    expect(theRun()).toMatchObject({ status: "active", current_node_key: "ask", reprompt_count: 0 });
    // A redelivered tap sends nothing more.
    await dispatch(tap(DATE_REPLY_IDS.pick, "Pick a date"));
    expect(sentTexts()).toHaveLength(1);
    // Typing still answers.
    await dispatch(text("24/12"));
    expect(theRun().vars).toEqual({ date: "2026-12-24", date_text: "Thu, 24 Dec" });
  });

  it("sends the Ready calendar tied to this run and step, looked up in the run's own workspace", async () => {
    h.calendarForm = "form-cal";
    setup(DATE_ANSWER_DEFAULTS, true);
    expect((await dispatch(tap(DATE_REPLY_IDS.pick, "Pick a date"))).outcome).toBe("waiting");
    expect(h.calendarLookups).toEqual([["acct-1", "cv-1"]]);
    expect(h.sendForm).toHaveBeenCalledTimes(1);
    expect(h.sendForm.mock.calls[0][0]).toMatchObject({ accountId: "acct-1", formId: "form-cal", flowRunId: "run-1", nodeKey: "ask", cta: "Pick a date", sender: "bot" });
    expect(sentTexts()).toEqual([]);
  });
});

describe("an old date step is unchanged", () => {
  it("asks in plain text, accepts only the two formats, and stores no friendly date", async () => {
    setup({});
    await dispatch(text("book"));
    expect(h.sendButtons).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual(["Which day?"]);
    // "tomorrow" is not a date for an old step: the flow's fallback re-asks.
    expect((await dispatch(text("tomorrow"))).outcome).toBe("fallback_fired");
    expect(theRun().vars).toEqual({});
    await dispatch(text("24/12/2026"));
    expect(theRun().vars).toEqual({ date: "2026-12-24" });
    expect(sentTexts().at(-1)).toMatch(/\(2026-12-24\)$/);
  });
});
