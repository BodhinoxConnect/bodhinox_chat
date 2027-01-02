// Backlog 270: the line under "Your next post", with the real English texts.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";

vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn() }));
vi.mock("@/hooks/use-workspace-time", () => ({ useWorkspaceTime: () => ({ formatDate: (at: string) => at }) }));

import type { NextPostView } from "@/lib/instagram/next-posts";
import { NextPostLine } from "./next-post-status";
import { setTriggerAccount } from "./ig-trigger-config";

const line = (trigger?: Partial<NextPostView>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <NextPostLine onRestart={() => {}} formatDate={(at) => at.slice(0, 10)} trigger={trigger && { nextAfter: "2027-01-01T00:00:00.000Z", place: null, post: null, ...trigger }} />
  </NextIntlClientProvider>);

it("says the place in line, the post, or that the automation is not live", () => {
  expect(line({ place: 1 })).toContain("First in line");
  expect(line({ place: 3 })).toContain("Number 3 in line");
  expect(line()).toContain("when it is live");
  expect(line({})).toContain("when it is live");
  // Only one that has its post offers to wait for another.
  expect(line({ place: 1 }) + line()).not.toContain("<button");
  const linked = line({ post: { mediaId: "1", instagramAccountId: "a", boundAt: "2027-01-02T10:00:00.000Z", permalink: "https://www.instagram.com/p/abc/" } });
  expect(linked).toContain("Linked to a post on 2027-01-02");
  expect(linked).toContain('href="https://www.instagram.com/p/abc/"');
  expect(linked).toMatch(/<button[^>]*>Wait for a new post<\/button>/);
  const old = line({ post: { mediaId: "1", instagramAccountId: "a", boundAt: null, permalink: "https://www.instagram.com/p/abc/" } });
  expect(old).toContain("Linked to its post");
  expect(old).toContain('href="https://www.instagram.com/p/abc/"');
  expect(old).toContain("Wait for a new post");
});

it("another account is a new wait for its next post, only with the line", () => {
  const now = new Date("2027-01-05T00:00:00.000Z"), config = { post_scope: "next", next_after: "2027-01-01T00:00:00.000Z", instagram_account_id: "a" };
  expect(setTriggerAccount(config, "b", now, true)).toMatchObject({ instagram_account_id: "b", next_after: now.toISOString() });
  expect(setTriggerAccount(config, "a", now, true)).toMatchObject({ next_after: config.next_after });
  expect(setTriggerAccount(config, "b", now)).toMatchObject({ instagram_account_id: "b", next_after: config.next_after });
});
