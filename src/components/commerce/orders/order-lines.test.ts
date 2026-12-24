import { describe, expect, it, vi } from "vitest";

vi.mock("./order-api", () => ({ listSellableVariants: vi.fn() }));
import { addLine, linesTotal, MAX_QTY, setLineQty } from "./order-lines";

const v = (id: string, available: number | null, price_minor = 100) => ({ id, product_id: id, name: id, sku: id, price_minor, available });

describe("order lines", () => {
  it("adds a product once, then counts it up to its stock", () => {
    let lines = addLine([], v("a", 2));
    lines = addLine(addLine(lines, v("a", 2)), v("a", 2));
    expect(lines).toEqual([{ variant: v("a", 2), qty: 2 }]);
  });
  it("never adds a product that is out of stock", () => expect(addLine([], v("a", 0))).toEqual([]));
  it("caps a typed quantity at the stock, or at the limit when made to order", () => {
    expect(setLineQty([{ variant: v("a", 5), qty: 1 }], "a", 40)[0].qty).toBe(5);
    expect(setLineQty([{ variant: v("a", null), qty: 1 }], "a", 4000)[0].qty).toBe(MAX_QTY);
  });
  it("removes a line at none", () => expect(setLineQty([{ variant: v("a", 5), qty: 1 }], "a", 0)).toEqual([]));
  it("adds up the lines", () => expect(linesTotal([{ variant: v("a", 5, 250), qty: 2 }, { variant: v("b", null, 99), qty: 1 }])).toBe(599));
});
