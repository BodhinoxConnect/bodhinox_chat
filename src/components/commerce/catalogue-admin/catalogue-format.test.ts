import { describe, expect, it, vi } from "vitest";
import { enableRegionFormats, REGION_COOKIE } from "@/lib/format/region";
import { bpsToPercent, moneyInput, moneyText, percentToBps, priceRange } from "./catalogue-format";

describe("catalogue form helpers", () => {
  it("turns percent text into basis points and back", () => {
    expect(percentToBps("18")).toBe(1800);
    expect(percentToBps("12.5")).toBe(1250);
    expect(percentToBps("0")).toBe(0);
    expect(percentToBps(" ")).toBeNull();
    expect(percentToBps("100.01")).toBeUndefined();
    expect(percentToBps("-1")).toBeUndefined();
    expect(percentToBps("5.125")).toBeUndefined();
    expect([1800, 1250, 5, 0].map(bpsToPercent)).toEqual(["18", "12.5", "0.05", "0"]);
    expect(bpsToPercent(null)).toBe("");
  });

  it("parses money exactly in the store currency's minor units", () => {
    expect(moneyInput("499.00", "INR")).toBe(49900);
    expect(moneyInput("1,299.5", "INR")).toBe(129950);
    expect(moneyInput("500", "JPY")).toBe(500);
    expect(moneyInput("1.5", "JPY")).toBeUndefined();
    expect(moneyInput("1.234", "KWD")).toBe(1234);
    expect(moneyInput("", "INR")).toBeNull();
    expect(moneyInput("10", null)).toBeUndefined();
    expect(moneyInput("abc", "INR")).toBeUndefined();
    expect(moneyText(49900, "INR")).toBe("499.00");
    expect(moneyText(null, "INR")).toBe("");
    expect(priceRange(19900, 49900, "INR", "en-IN")).toBe("₹199.00 – ₹499.00");
    expect(priceRange(null, null, "INR", "en")).toBeNull();
  });

  it("reads and fills prices in the region's format", () => {
    expect(moneyInput("500,00", "EUR")).toBeUndefined();
    vi.stubGlobal("document", { cookie: `${REGION_COOKIE}=de-DE` });
    const off = enableRegionFormats();
    try {
      expect(moneyInput("500,00", "EUR")).toBe(50000);
      expect(moneyInput("500.00", "EUR")).toBeUndefined();
      expect(moneyText(123450, "EUR")).toBe("1234,50");
      expect(moneyInput(moneyText(123450, "EUR"), "EUR")).toBe(123450);
    } finally {
      off();
      vi.unstubAllGlobals();
    }
  });

});
