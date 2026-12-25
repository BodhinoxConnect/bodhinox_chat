// The stock tables: a long list is folded to 10 rows with a button for the rest.
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import en from "../../../../messages/en.json";
import { FoldedTable, mainCurrency } from "./insights-panel";

const table = (count: number) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <FoldedTable caption="Stock" rows={Array.from({ length: count }, (_, n) => ({ n }))} rowKey={(r) => String(r.n)} initial={{ key: "n", dir: 1 }}
      columns={[{ key: "n", label: "Units", numeric: true, sort: (r: { n: number }) => r.n, cell: (r: { n: number }) => r.n }]} />
  </NextIntlClientProvider>);

describe("mainCurrency", () => {
  it("opens on the currency with the most orders, not the first by name", () => {
    expect(mainCurrency([{ currency: "AED", orders: 1 }, { currency: "INR", orders: 300 }, { currency: "INR", orders: 200 }], ["AED", "INR"])).toBe("INR");
    expect(mainCurrency([], ["AED", "INR"])).toBe("AED");
    expect(mainCurrency([], [])).toBe("");
  });
});

describe("FoldedTable", () => {
  it("shows 10 rows and a button for all of them", () => {
    const html = table(23);
    expect(html.match(/<tr/g)).toHaveLength(11); // the header row and 10 rows
    expect(html).toContain("Show all 23");
  });

  it("has no button when every row fits", () => {
    const html = table(10);
    expect(html.match(/<tr/g)).toHaveLength(11);
    expect(html).not.toContain("Show all");
  });
});
