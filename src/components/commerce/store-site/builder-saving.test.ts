import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShopDocument } from "@/lib/commerce/shop-sections";
import type { DraftCopy } from "@/lib/commerce/store-draft-copy";
import { GAP_MS, IDLE_MS, OldVersions, outcomeOf, RETRY_MS, sameDocument, saveDue } from "./builder-saving";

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
    expect(outcomeOf({ ok: false, status: 409, code: "other_shop" })).toBe("other");
    for (const [status, code] of [[400, "invalid"], [403, "feature_unavailable"], [409, "shop_not_set_up"], [413, undefined]] as const) expect(outcomeOf({ ok: false, status, code })).toBe("refused");
    for (const status of [0, 401, 408, 429, 500, 503]) expect(outcomeOf({ ok: false, status })).toBe("failed");
  });
  it("finds its own draft again whatever the order of the keys", () => {
    expect(sameDocument({ a: 1, b: { c: [1, { d: 2, e: undefined }] } }, { b: { c: [1, { d: 2 }] }, a: 1 })).toBe(true);
    expect(sameDocument({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  });
});

describe("a version from before a newer draft", () => {
  it("does not save by itself, with what is changed on it, until the owner saves", () => {
    const versions = new OldVersions();
    const [first, mine, newer, changed, onNewer] = [{}, {}, {}, {}, {}];
    versions.changed(mine);
    versions.stepped(first);
    expect(versions.held).toBe(false);
    versions.opened([first, mine]);
    expect(versions.held).toBe(false);
    versions.changed(onNewer);
    versions.stepped(newer);
    expect(versions.held).toBe(false);
    versions.stepped(mine);
    expect(versions.held).toBe(true);
    versions.changed(changed);
    versions.stepped(first);
    versions.stepped(changed);
    expect(versions.held).toBe(true);
    // Redo, back to the newer draft.
    versions.stepped(onNewer);
    expect(versions.held).toBe(false);
    versions.stepped(mine);
    versions.settled();
    expect(versions.held).toBe(false);
    versions.stepped(mine);
    expect(versions.held).toBe(false);
  });
});

describe("the copies in this browser", () => {
  const kept = new Map<string, string>();
  const doc = { template: "wellness", theme: {}, sections: [], menu: [], footer: {}, pages: {}, policies: {} } as unknown as ShopDocument;
  const copy = (patch: Partial<DraftCopy> = {}): DraftCopy => ({ user: "u", account: "a", tab: "t1", version: 3, at: Date.now(), doc, ...patch });
  let open: string[];
  let heard: Array<{ onmessage: (() => void) | null }>;
  beforeEach(() => {
    kept.clear();
    open = [];
    heard = [];
    vi.resetModules();
    vi.stubGlobal("localStorage", {
      get length() { return kept.size; }, key: (i: number) => [...kept.keys()][i] ?? null,
      getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key),
    });
    vi.stubGlobal("navigator", { locks: { query: async () => ({ held: open.map((name) => ({ name })) }) } });
    vi.stubGlobal("BroadcastChannel", class {
      onmessage: (() => void) | null = null;
      constructor() { heard.push(this); }
      postMessage() { heard.forEach((other) => { if (other !== this) other.onmessage?.(); }); }
      close() {}
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const load = () => import("@/lib/commerce/store-draft-copy");

  it("belong to one user, one shop and one tab", async () => {
    const { openDraftCopies, removeDraftCopy, writeDraftCopy } = await load();
    const now = Date.now();
    for (const [i, place] of [{}, { tab: "t2" }, { account: "b" }].entries()) writeDraftCopy(copy({ ...place, at: now + i }));
    expect(openDraftCopies({ user: "u", account: "a" }).map((c) => c.tab)).toEqual(["t2", "t1"]);
    removeDraftCopy(copy());
    expect(openDraftCopies({ user: "u", account: "a" }).map((c) => c.tab)).toEqual(["t2"]);
    expect(openDraftCopies({ user: "u", account: "b" })).toHaveLength(1);
  });
  it("of someone else, too old or broken are removed, with those from before they had an owner", async () => {
    const { COPY_AGE_MS, openDraftCopies, writeDraftCopy } = await load();
    writeDraftCopy(copy());
    const [key] = kept.keys();
    kept.set("bodhinox-store-unsaved", JSON.stringify({ shop: "asha", version: 1, doc }));
    for (const broken of ["{", "3", "[]", JSON.stringify(copy({ version: "3" as never })), JSON.stringify(copy({ user: "x" })), JSON.stringify(copy({ doc: { sections: [] } as never })), JSON.stringify(copy({ at: Date.now() - COPY_AGE_MS }))]) {
      kept.set(key, broken);
      expect(openDraftCopies({ user: "u", account: "a" })).toEqual([]);
      expect(kept.size).toBe(0);
    }
    kept.set("another-key", "stays");
    writeDraftCopy(copy());
    expect(openDraftCopies({ user: "someone else", account: "a" })).toEqual([]);
    expect([...kept.keys()]).toEqual(["another-key"]);
  });
  it("are a few, the latest ones", async () => {
    const { COPIES_KEPT, openDraftCopies, writeDraftCopy } = await load();
    const now = Date.now();
    for (let i = 0; i < COPIES_KEPT + 3; i++) writeDraftCopy(copy({ tab: `t${i}`, at: now + i }));
    expect(openDraftCopies({ user: "u", account: "a" }).map((c) => c.tab)).toEqual(Array.from({ length: COPIES_KEPT }, (_, i) => `t${COPIES_KEPT + 2 - i}`));
  });
  it("of a tab that is still open are not offered", async () => {
    const { abandonedCopies, writeDraftCopy } = await load();
    for (const tab of ["me", "open", "gone"]) writeDraftCopy(copy({ tab }));
    open = ["bodhinox-store-unsaved:open", "bodhinox-store-unsaved:me"];
    expect((await abandonedCopies({ user: "u", account: "a" }, "me")).map((c) => c.tab)).toEqual(["gone"]);
  });
  it("are gone after sign-out and are not written again, here and in another tab", async () => {
    const here = await load();
    vi.resetModules();
    const there = await load();
    expect(there).not.toBe(here);
    here.openDraftCopies({ user: "u", account: "a" });
    there.openDraftCopies({ user: "u", account: "a" });
    there.writeDraftCopy(copy());
    here.forgetDraftCopies();
    expect(kept.size).toBe(0);
    here.writeDraftCopy(copy());
    there.writeDraftCopy(copy());
    expect(kept.size).toBe(0);
    // The next time the builder opens, after signing in, copies are kept again.
    there.openDraftCopies({ user: "u", account: "a" });
    there.writeDraftCopy(copy());
    expect(kept.size).toBe(1);
  });
});
