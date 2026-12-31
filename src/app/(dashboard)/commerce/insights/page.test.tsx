// Shop reports asks for the Automations report (v1.4-k) only while SHOP_AUTOMATION_RESULTS_ENABLED is exactly "true", and for the
// checkout links (backlog 313 c) only while CLICK_DETAILS_ENABLED is.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/commerce/insights/insights-panel", () => ({ InsightsPanel: () => null }));

import Page, { dynamic } from "./page";

afterEach(() => vi.unstubAllEnvs());

describe("shop reports page", () => {
  it.each([["", false], ["TRUE", false], ["true", true]])("with a switch %j passes its report=%s, read per request", (value, on) => {
    vi.stubEnv("SHOP_AUTOMATION_RESULTS_ENABLED", value);
    vi.stubEnv("CLICK_DETAILS_ENABLED", "");
    expect(Page().props).toEqual({ automations: on, checkoutLinks: false });
    vi.stubEnv("SHOP_AUTOMATION_RESULTS_ENABLED", "");
    vi.stubEnv("CLICK_DETAILS_ENABLED", value);
    expect(Page().props).toEqual({ automations: false, checkoutLinks: on });
    expect(dynamic).toBe("force-dynamic");
  });
});
