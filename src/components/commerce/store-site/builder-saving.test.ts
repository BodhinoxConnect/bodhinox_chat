import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShopDocument } from "@/lib/commerce/shop-sections";
import { GAP_MS, IDLE_MS, outcomeOf, RETRY_MS, sameDocument, saveDue } from "./builder-saving";

describe("when the draft saves by itself", () => {
  const T = 1_000_000;
  it("waits for a quiet moment, and starts again with every change", () => {
    expect(saveDue({ editedAt: T, triedAt: 0, failures: 0, wait: 0 })).toBe(T + IDLE_MS);
    expect(saveDue({ editedAt: T + 3_000, triedAt: 0, failures: 0, wait: 0 })).toBe(T + 3_000 + IDLE_MS);
  });
  it("keeps far from the limit of 30 requests a minute", () => {
    expect(saveDue({ editedAt: T + 100, triedAt: T, failures: 0, wait: 0 })).toBe(T + GAP_MS);
    expect(60_000 / GAP_MS).toBeLessThanOrEqual(4);
  });
  it("tries again after growing pauses, whatever is changed meanwhile, and then stops", () => {
    RETRY_MS.forEach((pause, i) => {
      expect(pause).toBeGreaterThan(RETRY_MS[i - 1] ?? 0);
      expect(saveDue({ editedAt: T - 1, triedAt: T, failures: i + 1, wait: 0 })).toBe(T + pause);
      expect(saveDue({ editedAt: T + 1, triedAt: T, failures: i + 1, wait: 0 })).toBe(T + pause);
    });
    const failures = RETRY_MS.length + 1;
    expect(saveDue({ editedAt: T - 1, triedAt: T, failures, wait: 0 })).toBeNull();
    // A later change is worth one more try, not sooner than the longest pause.
    expect(saveDue({ editedAt: T + 1, triedAt: T, failures, wait: 0 })).toBe(T + RETRY_MS.at(-1)!);
  });
  it("waits as long as the server asks", () => {
    expect(saveDue({ editedAt: T, triedAt: T, failures: 1, wait: 50_000 })).toBe(T + 50_000);
  });
});

describe("what an answer means", () => {
  it("only tries again when that can help", () => {
    expect(outcomeOf({ ok: true, status: 200 })).toBe("ok");
    expect(outcomeOf({ ok: false, status: 409, code: "conflict" })).toBe("conflict");
    for (const [status, code] of [[400, "invalid"], [403, "feature_unavailable"], [409, "shop_not_set_up"], [413, undefined]] as const) expect(outcomeOf({ ok: false, status, code })).toBe("refused");
    for (const status of [0, 401, 408, 429, 500, 503]) expect(outcomeOf({ ok: false, status })).toBe("failed");
  });
  it("finds its own draft again whatever the order of the keys", () => {
    expect(sameDocument({ a: 1, b: { c: [1, { d: 2, e: undefined }] } }, { b: { c: [1, { d: 2 }] }, a: 1 })).toBe(true);
    expect(sameDocument({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  });
});

describe("the copy in this browser", () => {
  const kept = new Map<string, string>();
  const doc = { template: "wellness", theme: {}, sections: [], menu: [], footer: {}, pages: {}, policies: {} } as unknown as ShopDocument;
  beforeEach(() => {
    kept.clear();
    vi.resetModules();
    vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) });
  });
  afterEach(() => vi.unstubAllGlobals());
  const load = () => import("@/lib/commerce/store-draft-copy");

  it("is one, and only of its own shop", async () => {
    const { readDraftCopy, removeDraftCopy, writeDraftCopy } = await load();
    writeDraftCopy({ shop: "a", version: 3, doc });
    expect(readDraftCopy("a")).toEqual({ shop: "a", version: 3, doc });
    expect(readDraftCopy("b")).toBeNull();
    removeDraftCopy("b");
    expect(kept.size).toBe(1);
    writeDraftCopy({ shop: "b", version: 1, doc });
    expect([kept.size, readDraftCopy("a")]).toEqual([1, null]);
    removeDraftCopy("b");
    expect(kept.size).toBe(0);
  });
  it("is left alone when it is not one", async () => {
    const { readDraftCopy, writeDraftCopy } = await load();
    writeDraftCopy({ shop: "a", version: 3, doc });
    const [key] = kept.keys();
    for (const broken of ["{", "3", "[]", JSON.stringify({ shop: "a", version: "3", doc }), JSON.stringify({ shop: "a", version: 3, doc: { sections: [] } })]) { kept.set(key, broken); expect(readDraftCopy("a")).toBeNull(); }
  });
  it("is gone after sign-out, and stays gone", async () => {
    const { forgetDraftCopies, writeDraftCopy } = await load();
    writeDraftCopy({ shop: "a", version: 3, doc });
    forgetDraftCopies();
    writeDraftCopy({ shop: "a", version: 4, doc });
    expect(kept.size).toBe(0);
  });
});
