import { createTranslator } from "next-intl";
import { expect, it, vi } from "vitest";
import en from "../../../../../../messages/en.json";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));

import { describePayload } from "./run-shared";

it("the run history says in words what ask to follow did (v3.3-b)", () => {
  const t = createTranslator({ locale: "en", messages: en, namespace: "Flows.logs.events" }) as never;
  const say = (reason: string) => describePayload({ reason, detail: "P2002" }, t, (key) => key, (code) => code, false);
  expect(say("follow_remembered")).toBe("Seen following in the last 30 days, not asked again");
  expect(say("follow_gate_sent_anyway")).toBe("The tries were used up, went on without a follow");
  expect(say("follow_try_not_counted")).toBe("The try could not be counted, so the person is asked again");
  expect(say("other")).toContain("P2002");
});
