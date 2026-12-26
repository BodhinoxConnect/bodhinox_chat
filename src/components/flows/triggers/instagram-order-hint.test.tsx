// Backlog 339: an order or payment trigger in an Instagram flow says that Instagram's 24-hour window applies.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn(() => new Promise(() => {})) }));

import type { FlowTriggerType } from "@/lib/flows/types";
import { TriggerForm } from "./trigger-form";

const render = (type: FlowTriggerType, instagramOnly: boolean) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <TriggerForm type={type} config={{}} onChange={() => {}} instagramOnly={instagramOnly} shareToStoryOn={false} />
  </NextIntlClientProvider>,
);

describe("the hint under an order trigger", () => {
  it("shows in an Instagram flow only", () => {
    for (const type of ["order_shipped", "order_delivered", "payment_received", "refund_completed"] as const) {
      expect(render(type, true), type).toContain("instagram-order-hint");
      expect(render(type, false), type).not.toContain("instagram-order-hint");
    }
    expect(render("manual", true)).not.toContain("instagram-order-hint");
  });
});
