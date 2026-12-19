// v2.4-c: the automation list names an "any ad" comment trigger as such.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn(async () => new Response("{}", { status: 503 })) }));

import { describeTrigger } from "./flow-list";

const t = ((key: string, values?: Record<string, unknown>) => (values ? `${key}(${JSON.stringify(values)})` : key)) as unknown as Parameters<typeof describeTrigger>[1];

describe("describeTrigger, ig_comment", () => {
  it("labels an any-ad trigger, and leaves the other scopes as they were", () => {
    expect(describeTrigger({ trigger_type: "ig_comment", config: { post_scope: "any", any_ad: true } }, t)).toBe("triggerIgCommentAnyAd");
    expect(describeTrigger({ trigger_type: "ig_comment", config: { post_scope: "any" } }, t)).toBe("triggerIgCommentAny");
    expect(describeTrigger({ trigger_type: "ig_comment", config: { post_scope: "next" } }, t)).toBe("triggerIgCommentNext");
    expect(describeTrigger({ trigger_type: "ig_comment", config: { post_scope: "specific", media_ids: ["1"] } }, t))
      .toBe('triggerIgCommentSpecific({"count":1})');
  });
});
