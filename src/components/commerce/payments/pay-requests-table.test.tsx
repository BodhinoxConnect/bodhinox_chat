import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "@app-messages";
import { PayRequestActions } from "./pay-requests-table";
import { PAY_REQUEST_STATUSES, type PayRequestStatus } from "./payment-api";

const actions = (status: PayRequestStatus) => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ Payments: en.Payments }}>
      <PayRequestActions status={status} busy={false} onAct={() => {}} />
    </NextIntlClientProvider>,
  );
  return [html.includes(`aria-label="${en.Payments.payInChat.recheck}"`) && "recheck", html.includes(`aria-label="${en.Payments.payInChat.cancel}"`) && "cancel"].filter(Boolean);
};

describe("In chat tab actions", () => {
  it("cancels only a request waiting for payment, and re-checks anything not settled", () => {
    expect(Object.fromEntries(PAY_REQUEST_STATUSES.map((s) => [s, actions(s)]))).toEqual({
      claimed: ["recheck"], sent: ["recheck", "cancel"], paid: [], failed: ["recheck"], cancelled: ["recheck"],
      expired: ["recheck"], rejected: [], unknown: ["recheck"],
    });
  });
});
