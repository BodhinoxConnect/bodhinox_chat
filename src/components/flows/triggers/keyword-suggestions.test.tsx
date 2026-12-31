// v3.3-a: "Suggest keywords". The call and what each answer says, with the real English texts.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));

import { askKeywordSuggestions, SuggestedWords, type SuggestResult } from "./keyword-suggestions";

const render = (result: SuggestResult, keywords: string[] = []) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <SuggestedWords result={result} keywords={keywords} onAdd={() => {}} />
  </NextIntlClientProvider>);
const answer = (body: unknown, status = 200) => vi.fn(async () => Response.json(body, { status }));

describe("keyword suggestions", () => {
  it("asks for the chosen post of the account", async () => {
    const fetcher = answer({ words: ["price", 3, "blue"], comments: 180 });
    expect(await askKeywordSuggestions("acc", "17900000000000001", fetcher)).toEqual({ words: ["price", "blue"], comments: 180 });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/instagram/accounts/acc/keyword-suggestions");
    expect([init.method, JSON.parse(String(init.body))]).toEqual(["POST", { mediaId: "17900000000000001" }]);
  });

  it("says what went wrong for each refusal, a lost connection and an answer it cannot read", async () => {
    const problem = async (status: number) => (await askKeywordSuggestions("acc", "1", answer({ error: "x" }, status)) as { problem: string }).problem;
    expect(await Promise.all([400, 404, 409, 429, 403, 502, 503].map(problem))).toEqual(
      ["suggestBadPost", "suggestBadPost", "suggestReconnect", "suggestWait", "suggestFailed", "suggestFailed", "suggestFailed"]);
    expect(await askKeywordSuggestions("acc", "1", vi.fn(async () => { throw new Error("offline"); }))).toEqual({ problem: "suggestFailed" });
    expect(await askKeywordSuggestions("acc", "1", answer({ words: "price" }))).toEqual({ problem: "suggestFailed" });
    expect(render({ problem: "suggestWait" })).toMatch(/role="alert"[^>]*>Too many tries\. Wait a minute, then try again\./);
  });

  it("offers each word once, and marks the ones already in the list (any case)", () => {
    const html = render({ words: ["price", "blue"], comments: 200 }, ["PRICE"]);
    expect(html).toContain("Most used in 200 comments.");
    expect(html).toMatch(/<button[^>]*aria-label="price, added"[^>]*aria-disabled="true"|<button[^>]*aria-disabled="true"[^>]*aria-label="price, added"/);
    const blue = /<button[^>]*aria-label="Add blue"[^>]*>/.exec(html)?.[0] ?? "";
    expect(blue).not.toBe("");
    expect(blue).not.toContain('aria-disabled="true"');
  });

  it("adds nothing to a full list", () => {
    const html = render({ words: ["blue"], comments: 9 }, Array.from({ length: 50 }, (_, i) => `k${i}`));
    expect(/<button[^>]*aria-label="Add blue"[^>]*>/.exec(html)?.[0]).toContain('aria-disabled="true"');
  });

  it("explains an empty answer", () => {
    expect(render({ words: [], comments: 40 })).toContain("No word was used by 3 or more people in the last 40 comments.");
    expect(render({ words: [], comments: 0 })).toContain("This post has no comments to read.");
  });
});
