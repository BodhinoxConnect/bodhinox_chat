"use client";

// The messenger's calls to /api/support/*: same-origin authFetch (session refresh, CSRF header on
// writes). The views mirror src/lib/support/support.ts (plan §6.2, §8, §12.5); files are read back
// through the session-checked attachment route, never from storage directly.

import { authFetch } from "@/lib/auth/client";
import type {
  KhagaNotice, SupportAnnotation, SupportAuthor, SupportElement, SupportRect, SupportStatus, SupportTicketStatus, SupportTopic,
  SupportViewport,
} from "@/lib/support/support-input";

export interface SupportConversationView {
  id: string;
  subject: string;
  status: SupportStatus;
  topic: SupportTopic | null;
  lastAuthor: SupportAuthor;
  lastMessageAt: string;
  handedOff: boolean;
  ticketKey: string | null;
  ticketStatus: SupportTicketStatus | null;
  assigneeName: string | null;
  closedAt: string | null;
  csat: "good" | "bad" | null;
  unread: boolean;
  own: boolean;
  authorName: string | null;
  preview: string | null;
  previewNotice: KhagaNotice | null;
}

export interface SupportAttachmentView {
  id: string;
  kind: "file" | "screenshot";
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  scanState: "not_scanned" | "clean" | "infected";
}

export interface SupportMessageView {
  id: string;
  author: SupportAuthor;
  body: string;
  notice: KhagaNotice | null;
  staffName: string | null;
  systemEvent: string | null;
  annotations: SupportAnnotation[] | null;
  attachments: SupportAttachmentView[];
  articles: { id: string; title: string }[];
  createdAt: string;
}

export interface SupportThread { conversation: SupportConversationView; messages: SupportMessageView[] }

/** A saved page note: private to the member until a message takes it (plan §8). */
export interface SupportDraftView {
  id: string;
  path: string;
  selector: string;
  element: SupportElement;
  note: string;
  rect: SupportRect | null;
  viewport: SupportViewport | null;
  screenshotId: string | null;
  createdAt: string;
}

export interface NewDraft {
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
}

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
  handoff: (id: string, topic: SupportTopic | null) =>
    call<{ thread: SupportThread }>(`/api/support/conversations/${id}`, { method: "PATCH", body: { action: "handoff", topic } }),
  rate: (id: string, rating: "good" | "bad", comment: string | null) =>
    call<{ thread: SupportThread }>(`/api/support/conversations/${id}/csat`, { method: "POST", body: { rating, comment } }),
  search: (q: string) => call<{ articles: HelpResult[] }>(`/api/support/help?q=${encodeURIComponent(q)}`),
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
  drafts: () => call<{ drafts: SupportDraftView[] }>("/api/support/drafts"),
  addDraft: (d: NewDraft) => call<{ draft: SupportDraftView }>("/api/support/drafts", { method: "POST", body: d }),
  removeDraft: (id: string) => call<unknown>(`/api/support/drafts/${id}`, { method: "DELETE" }),
};
