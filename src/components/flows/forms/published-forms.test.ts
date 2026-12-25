import { expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("@/lib/auth/client", () => ({ authFetch: h.authFetch }));

import { loadFailed, loadPublishedForms, stillLoading } from "./use-pickers";

it("lists the published forms only", async () => {
  h.authFetch.mockResolvedValue(Response.json({ forms: [{ id: "a", name: "A", status: "published" }, { id: "b", name: "B", status: "draft" }] }));
  expect((await loadPublishedForms()).map((f) => f.id)).toEqual(["a"]);
});

it("reports forms that cannot be read instead of an empty list", async () => {
  h.authFetch.mockResolvedValue(new Response(null, { status: 500 }));
  await expect(loadPublishedForms()).rejects.toThrow();
  h.authFetch.mockRejectedValue(new Error("offline"));
  await expect(loadPublishedForms()).rejects.toThrow();
});

it("does not take a workspace without forms for a failed or a waiting list", () => {
  expect(loadFailed([])).toBe(false);
  expect(stillLoading([])).toBe(false);
});
