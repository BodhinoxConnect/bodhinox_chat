// Shop reports asks for the Automations report (v1.4-k) only while SHOP_AUTOMATION_RESULTS_ENABLED is exactly "true".
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/commerce/insights/insights-panel", () => ({ InsightsPanel: () => null }));

import Page, { dynamic } from "./page";

afterEach(() => vi.unstubAllEnvs());

describe("shop reports page", () => {
  it.each([["", false], ["TRUE", false], ["true", true]])("with the switch %j passes automations=%s, read per request", (value, on) => {
    vi.stubEnv("SHOP_AUTOMATION_RESULTS_ENABLED", value);
    expect(Page().props).toEqual({ automations: on });
    expect(dynamic).toBe("force-dynamic");
  });
});
