"use client";

// The messenger's calls to /api/support/*: same-origin authFetch (session refresh, CSRF header on
// writes). The views are the server's (src/lib/support/support.ts, drafts.ts); files are read back
// through the session-checked attachment route, never from storage directly.

import { authFetch } from "@/lib/auth/client";
import type { AnnotationDetails } from "@/lib/support/annotation-location";
import type { SupportDraftView } from "@/lib/support/drafts";
import type { SupportAttachmentView, SupportConversationView, SupportThread } from "@/lib/support/support";
import type { SupportElement, SupportRect, SupportTopic, SupportViewport } from "@/lib/support/support-input";

// Types only: the browser bundle never pulls in the server modules.
export type { SupportDraftView } from "@/lib/support/drafts";
export type {
  SupportAttachmentView, SupportConversationView, SupportMessageView, SupportThread,
} from "@/lib/support/support";

/** A new page note, with its location fields at the top level (the server cleans them). */
export interface NewDraft extends AnnotationDetails {
  path: string; selector: string; element: SupportElement; note: string;
  rect: SupportRect | null; viewport: SupportViewport | null; screenshotId: string | null;
}

export class SupportApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = "SupportApiError";
  }
}

async function parse<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new SupportApiError(response.status, typeof data?.code === "string" ? data.code : "failed");
  return data as T;
}

async function call<T>(path: string, init?: { method: string; body?: unknown }): Promise<T> {
  const response = await authFetch(path, init ? {
    method: init.method,
    ...(init.body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(init.body) }),
  } : { method: "GET" });
  return parse<T>(response);
}

export interface HelpResult { id: string; title: string; guide: string; excerpt: string }
export interface HelpArticleBody { id: string; title: string; guide: string; body: string }

export interface OutgoingMessage {
  message: string;
  attachmentIds: string[];
  draftIds: string[];
  clientRef: string;
  /** First message only: send it straight to the Bodhinox team as a ticket (Khaga does not answer). */
  handoff?: { topic: SupportTopic; page?: HandoffPageView };
  /** Internal testing workspaces only: a Quality Hub test case for the bug notes (the server checks and stamps it). */
  testCaseId?: string;
}

export type TestCaseStatus = "ok" | "unknown" | "wrong_module" | "mixed" | "not_allowed" | "unavailable";
export interface TestCaseCheckView {
  status: TestCaseStatus;
  testCase?: { id: string; title: string; module: { id: string; title: string } };
  pageModules?: string[];
}

/** Where the member is when the thread goes to the team (the ticket's context; no query or hash). */
export interface HandoffPageView { path?: string; viewport?: string }

/** The URL a member's browser reads one support file from (session-checked, never cached). */
export const supportFileUrl = (id: string) => `/api/support/attachments/${encodeURIComponent(id)}`;

export const supportApi = {
  list: () => call<{ conversations: SupportConversationView[]; unread: number }>("/api/support/conversations"),
  unread: () => call<{ unread: number }>("/api/support/unread"),
  thread: (id: string) => call<SupportThread>(`/api/support/conversations/${id}`),
  start: (m: OutgoingMessage) => call<{ id: string; thread: SupportThread }>("/api/support/conversations", { method: "POST", body: m }),
  send: (id: string, m: OutgoingMessage) =>
    call<{ thread: SupportThread }>(`/api/support/conversations/${id}/messages`, { method: "POST", body: m }),
  seen: (id: string) => call<{ thread: SupportThread }>(`/api/support/conversations/${id}`, { method: "PATCH", body: { action: "seen" } }),
  resolve: (id: string) => call<{ thread: SupportThread }>(`/api/support/conversations/${id}`, { method: "PATCH", body: { action: "resolve" } }),
  handoff: (id: string, topic: SupportTopic | null, page?: HandoffPageView) =>
    call<{ thread: SupportThread }>(`/api/support/conversations/${id}`, { method: "PATCH", body: { action: "handoff", topic, page } }),
  rate: (id: string, rating: "good" | "bad", comment: string | null) =>
    call<{ thread: SupportThread }>(`/api/support/conversations/${id}/csat`, { method: "POST", body: { rating, comment } }),
  search: (q: string) => call<{ articles: HelpResult[] }>(`/api/support/help?q=${encodeURIComponent(q)}`),
  /** Articles about the page the member is on (the first part of its address only). */
  pageHelp: (page: string) => call<{ articles: HelpResult[] }>(`/api/support/help?page=${encodeURIComponent(page)}`),
  article: (id: string) => call<{ article: HelpArticleBody }>(`/api/support/help?id=${encodeURIComponent(id)}`),

  // Files and screenshots: uploaded as the member's drafts, taken by the next message.
  upload: async (file: Blob, name: string, kind: "file" | "screenshot") => {
    const form = new FormData();
    form.append("file", file, name);
    form.append("kind", kind);
    return parse<{ attachment: SupportAttachmentView }>(await authFetch("/api/support/attachments", { method: "POST", body: form }));
  },
  draftFiles: () => call<{ attachments: SupportAttachmentView[] }>("/api/support/attachments"),
  removeFile: (id: string) => call<unknown>(supportFileUrl(id), { method: "DELETE" }),
  /** The file's bytes, read with the member's session (for thumbnails and downloads). */
  fileBlob: async (id: string) => {
    const response = await authFetch(supportFileUrl(id), { method: "GET" });
    if (!response.ok) throw new SupportApiError(response.status, "failed");
    return response.blob();
  },

  // Page notes (server-side drafts, private to the member).
  /** testCases: true only in an internal testing workspace (the Send box then offers a test case id). */
  drafts: () => call<{ drafts: SupportDraftView[]; testCases?: boolean }>("/api/support/drafts"),
  checkTestCase: (id: string, draftIds: string[]) =>
    call<TestCaseCheckView>("/api/support/test-cases/check", { method: "POST", body: { id, draftIds } }),
  addDraft: (d: NewDraft) => call<{ draft: SupportDraftView }>("/api/support/drafts", { method: "POST", body: d }),
  removeDraft: (id: string) => call<unknown>(`/api/support/drafts/${id}`, { method: "DELETE" }),
};
