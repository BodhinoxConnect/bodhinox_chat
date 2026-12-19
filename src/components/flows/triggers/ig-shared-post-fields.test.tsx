// v2.4-b: the shared-post trigger's settings read IG_SHARE_TRIGGER_ENABLED themselves (from
// /api/instagram/status): the "not switched on yet" note shows while it is off, and the reply
// delay is offered either way.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";

const h = vi.hoisted(() => ({ sharedOn: false }));
vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn(() => new Promise(() => {})) }));
vi.mock("./ig-post-picker", async (original) => ({
  ...(await original<typeof import("./ig-post-picker")>()),
  useInstagramAccounts: () => [],
  useSharedPostTriggerEnabled: () => h.sharedOn,
}));

import { TriggerForm } from "./trigger-form";
import { defaultTriggerConfig } from "./ig-trigger-config";

const render = (config: Record<string, unknown> = { frequency: "every_time" }) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <TriggerForm type="ig_shared_post" config={config} onChange={() => {}} instagramOnly shareToStoryOn={false} />
  </NextIntlClientProvider>,
);

beforeEach(() => { h.sharedOn = false; });

describe("IgSharedPostTriggerFields", () => {
  it("says the trigger is not switched on yet while IG_SHARE_TRIGGER_ENABLED is off", () => {
    const html = render();
    expect(html).toContain(en.Instagram.sharedPost.help);
    expect(html).toContain("Not switched on yet");
    expect(html).toContain('id="trigger-shared-reply-delay"');
  });

  it("drops the note once the switch is on, and keeps the reply delay", () => {
    h.sharedOn = true;
    const html = render({ frequency: "once_per_24h", reply_delay_seconds: 120 });
    expect(html).not.toContain("Not switched on yet");
    expect(html).toContain('id="trigger-shared-reply-delay"');
  });

  it("starts a new trigger as every time", () => {
    expect(defaultTriggerConfig("ig_shared_post")).toEqual({ frequency: "every_time" });
  });
});
