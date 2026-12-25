// v2.4-f: the public page's calls: the honeypot value reaches the request body, and the server's answer decides
// which credential the page saves with (a ref the server did not accept is replaced by the returned token).
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));

import { draftCredential, openPublicDraft, savePublicStep } from "./web-form-api";

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify({ step: 0, answers: {} }), { status: 200 }));
vi.stubGlobal("fetch", fetchMock);
afterEach(() => fetchMock.mockClear());

const sentBody = () => JSON.parse(String(fetchMock.mock.calls[0][1]?.body));

describe("public web form calls", () => {
  it("send the honeypot value with the draft and step calls", async () => {
    await openPublicDraft("abcdefghijkl", { ref: "r.s" }, "http://spam");
    expect(sentBody()).toEqual({ ref: "r.s", website: "http://spam" });
    fetchMock.mockClear();
    await savePublicStep("abcdefghijkl", { token: "t", screen: 0, answers: { a: 1 }, finish: false, website: "filled" });
    expect(sentBody()).toMatchObject({ token: "t", screen: 0, website: "filled" });
    fetchMock.mockClear();
    await savePublicStep("abcdefghijkl", { token: "t", screen: 0, answers: {} });
    expect(sentBody().website).toBe("");
  });

  it("let the server's answer decide the credential", () => {
    expect(draftCredential({ token: "new", linked: false }, { ref: "dead" })).toEqual({ token: "new" });
    expect(draftCredential({ linked: true }, { ref: "good" })).toEqual({ ref: "good" });
    expect(draftCredential({ linked: false }, { token: "old" })).toEqual({ token: "old" });
    expect(draftCredential({ linked: false }, { ref: "dead" })).toEqual({});
  });
});
