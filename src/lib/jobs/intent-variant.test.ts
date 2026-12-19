import { describe, expect, it } from "vitest";
import { intentVariantFor, withIntentVariant } from "./intent-variant";

describe("intent variant store", () => {
  it("gives the index only for the exact key, and null outside the store", async () => {
    expect(intentVariantFor("k")).toBeNull();
    await withIntentVariant("k", 2, async () => {
      await Promise.resolve();
      expect(intentVariantFor("k")).toBe(2);
      expect(intentVariantFor("k:caption")).toBeNull();
      expect(intentVariantFor("other")).toBeNull();
    });
    expect(intentVariantFor("k")).toBeNull();
  });
  it("just runs fn with a null index", async () => {
    await expect(withIntentVariant("k", null, async () => intentVariantFor("k"))).resolves.toBeNull();
  });
});
