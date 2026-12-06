"use client";

// The messenger's calls to /api/support/*: same-origin authFetch (session refresh, CSRF header on
// writes). Types come from the server modules as types only.

import { authFetch } from "@/lib/auth/client";
import type { SupportConversationView, SupportThread } from "@/lib/support/support";
import type { MemberAction, SupportAnnotation } from "@/lib/support/support-input";

export type { SupportConversationView, SupportMessageView, SupportThread } from "@/lib/support/support";

export class SupportApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = "SupportApiError";
  }
}

async function call<T>(path: string, init?: { method: string; body: unknown }): Promise<T> {
  const response = await authFetch(path, init ? {
    method: init.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(init.body),
  } : { method: "GET" });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new SupportApiError(response.status, typeof data?.code === "string" ? data.code : "failed");
  return data as T;
}

export interface HelpResult { id: string; title: string; guide: string; excerpt: string }
export interface HelpArticleBody { id: string; title: string; guide: string; body: string }

export const supportApi = {
  list: () => call<{ conversations: SupportConversationView[]; unread: number }>("/api/support/conversations"),
  unread: () => call<{ unread: number }>("/api/support/unread"),
  thread: (id: string) => call<SupportThread>(`/api/support/conversations/${id}`),
  start: (message: string, annotations: SupportAnnotation[] | null, clientRef: string) =>
    call<{ id: string; thread: SupportThread }>("/api/support/conversations", { method: "POST", body: { message, annotations, clientRef } }),
  send: (id: string, message: string, annotations: SupportAnnotation[] | null, clientRef: string) =>
    call<{ thread: SupportThread }>(`/api/support/conversations/${id}/messages`, { method: "POST", body: { message, annotations, clientRef } }),
  act: (id: string, action: MemberAction) =>
    call<{ thread: SupportThread }>(`/api/support/conversations/${id}`, { method: "PATCH", body: { action } }),
  search: (q: string) => call<{ articles: HelpResult[] }>(`/api/support/help?q=${encodeURIComponent(q)}`),
  article: (id: string) => call<{ article: HelpArticleBody }>(`/api/support/help?id=${encodeURIComponent(id)}`),
};
