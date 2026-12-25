import { describe, expect, it } from "vitest";
import { loadFailed } from "./card-load";

describe("loadFailed", () => {
  it("is true for no answer, a server error and too many requests", () => {
    expect([null, { ok: false, status: 500 }, { ok: false, status: 503 }, { ok: false, status: 429 }].map(loadFailed)).toEqual([true, true, true, true]);
  });
  it("is false for an answer and for a refusal, whose card stays hidden", () => {
    expect([{ ok: true, status: 200 }, { ok: false, status: 402 }, { ok: false, status: 403 }, { ok: false, status: 404 }].map(loadFailed)).toEqual([false, false, false, false]);
  });
});
