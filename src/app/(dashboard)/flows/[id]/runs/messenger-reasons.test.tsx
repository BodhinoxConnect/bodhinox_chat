// v2.3-g: why a Messenger run stopped, in the inbox's words; every other channel keeps the code read aloud.
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";

import en from "../../../../../../messages/en.json";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
import { EventLine, useRunReason, type EventRow } from "./run-shared";

const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>).replaceAll("&#x27;", "'");
function Reason({ code, messenger }: { code: string; messenger: boolean }) { return useRunReason(messenger)(code); }
const failure = en.Inbox.messenger.failure;

it("gives the codes of the Messenger flow sends a sentence", () => {
  const words: Record<string, string> = { window_closed: failure.messenger_window_closed, messenger_page_disconnected: failure.messenger_page_disconnected,
    contact_opted_out: en.Flows.messenger.reasons.contact_opted_out, channel_off: en.Flows.messenger.reasons.channel_off, meta_551: "Facebook refused the message (error 551)" };
  for (const [code, text] of Object.entries(words)) {
    expect(render(<Reason code={code} messenger />), code).toBe(text);
    expect(render(<Reason code={code} messenger={false} />), code).not.toBe(text);
  }
  expect(render(<Reason code="something_new" messenger />)).toBe(render(<Reason code="something_new" messenger={false} />));
});

it("says in the event line why the Failed path was taken or the send failed", () => {
  const line = (payload: object, messenger = true) => render(<EventLine messenger={messenger} ev={{ id: "e", event_type: "error", node_key: "hi", payload, created_at: "2026-12-30T00:00:00Z" } as unknown as EventRow} />);
  expect(line({ reason: "send_failed_path_taken", code: "window_closed" })).toContain(failure.messenger_window_closed);
  expect(line({ reason: "send_failed", detail: "Messenger: contact_opted_out" })).toContain(en.Flows.messenger.reasons.contact_opted_out);
  expect(line({ reason: "send_failed", detail: "Messenger: contact_opted_out" }, false)).not.toContain(en.Flows.messenger.reasons.contact_opted_out);
});
