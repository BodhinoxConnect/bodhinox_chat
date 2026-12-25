// The store's buyer, source and ad blocks: the finding, the fixed questions' answers, and what stays hidden.
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";

import en from "../../../../messages/en.json";
import type { ExploreAnswer } from "@/lib/analytics/explore/types";
import { GrowthBlocks } from "./growth-blocks";

let answers: Record<string, ExploreAnswer> = {};
let error = false;

vi.mock("@/components/analytics/builder/use-explore", () => ({
  useExplore: () => ({ answers, range: null, loading: false, refreshing: false, error, updatedAt: null, retry: () => {} }),
}));
vi.mock("@/components/analytics/builder/words", () => ({
  useExploreWords: () => ({
    value: (_: string, row: { key: string }) => ({ label: row.key, long: row.key }),
    measure: (id: string) => id,
    part: (_: string, key: string) => `part:${key}`,
  }),
  useVizFormat: () => (value: number | null) => String(value),
}));

const answer = (id: string, patch: Partial<ExploreAnswer> = {}): ExploreAnswer => ({
  id, status: "ok", columns: [], rows: [], totals: [], previous: null, previousTotals: null, currency: "INR", otherCurrencies: false, more: false, outlook: null, ...patch,
});
const all = (patch: Record<string, Partial<ExploreAnswer>> = {}) => Object.fromEntries(
  ["growth-buyers", "growth-buyer-totals", "growth-sources", "growth-ads", "growth-ads-lead"].map((id) => [id, answer(id, patch[id])]));
const render = () => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC"><GrowthBlocks /></NextIntlClientProvider>);

const buyers = (orders: number) => ({
  rows: [{ key: "returning", values: [6200, orders - 5] }, { key: "new", values: [3800, 5] }],
  totals: [10_000, orders],
});

beforeEach(() => { answers = all(); error = false; });

describe("GrowthBlocks", () => {
  it("states the finding only from 20 orders", () => {
    answers = all({ "growth-buyer-totals": buyers(20) });
    expect(render()).toContain("Returning buyers bring 62% of sales");
    answers = all({ "growth-buyer-totals": buyers(19) });
    expect(render()).not.toContain("Returning buyers bring");
  });

  it("points to Ads when nothing was spent", () => {
    expect(render()).toContain('href="/ads"');
  });

  it("lists campaigns by return", () => {
    answers = all({ "growth-ads": { totals: [300, 600, 2], rows: [
      { key: "a", name: "Low", values: [200, 200, 1] }, { key: "b", name: "High", values: [100, 400, 4] },
    ] } });
    const html = render();
    expect(html.indexOf("High")).toBeLessThan(html.indexOf("Low"));
  });

  it("never shows the kept figures of another period after a failed request", () => {
    answers = all({ "growth-buyer-totals": buyers(20), "growth-ads": { totals: [300, 777, 2] } });
    error = true;
    const html = render();
    expect(html).not.toContain("777");
    expect(html).not.toContain("6200");
  });

  it("shows no return when the sales were in another currency", () => {
    answers = all({ "growth-ads": { totals: [300, 0, 0], otherCurrencies: true } });
    const unknown = render();
    answers = all({ "growth-ads": { totals: [300, 0, 0] } });
    expect(unknown.match(/null/g)?.length ?? 0).toBeGreaterThan(render().match(/null/g)?.length ?? 0);
  });

  it("leaves out what is switched off or not allowed", () => {
    answers = all({ "growth-ads": { status: "off" } });
    expect(render()).not.toContain("What your ads earned back");
    answers = all(Object.fromEntries(["growth-buyers", "growth-buyer-totals", "growth-sources", "growth-ads"].map((id) => [id, { status: "role" as const }])));
    expect(render()).toBe("");
  });
});
