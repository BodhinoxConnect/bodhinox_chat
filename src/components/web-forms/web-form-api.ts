"use client";

// v2.4-f: browser-side calls to /api/web-forms (staff) and /api/public/forms (visitors).
// Staff requests go through authFetch (session and mutation-origin headers); the public
// page uses plain fetch, same origin, so the server's Origin check passes.

import { authFetch } from "@/lib/auth/client";
import type { AfterFinish, AfterSubmit } from "@/lib/web-forms/after-submit";
import type { FormDefinition } from "@/lib/whatsapp/forms/types";

export type WebFormStatus = "draft" | "live" | "closed";

export interface WebFormItem {
  id: string;
  public_key: string;
  name: string;
  status: WebFormStatus;
  reminder_enabled: boolean;
  reminder_after_minutes: number;
  reminder_text: string | null;
  created_at: string;
  updated_at: string;
  /** v2.4-g, present only while EMAIL_TOOLS_ENABLED is on. */
  email_tool_email_field?: string | null;
  email_tool_consent_field?: string | null;
}
export interface WebFormSummary extends WebFormItem { finished_count: number; open_count: number; /** Its public address (left-c). */ url?: string }
export interface WebForm extends WebFormItem { definition: FormDefinition; /** Backlog 189: what the visitor gets after sending. */ after_submit: AfterSubmit }

export interface WebFormDraftRow {
  id: string;
  contact_id: string | null;
  contact_name: string | null;
  step: number;
  status: "open" | "finished";
  reminder_status: string | null;
  reminder_reason: string | null;
  answers: Record<string, unknown>;
  /** Form field ids whose answer differs from the contact's own value (the contact was not changed). */
  conflict_fields: string[];
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface ApiError { path?: string; message: string }
export type WebFormResult =
  | { ok: true; form: WebForm; url?: string }
  | { ok: false; status: number; code?: string; errors: ApiError[] };

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

async function formResult(res: Response): Promise<WebFormResult> {
  const json = await readJson(res);
  if (res.ok && json.form) return { ok: true, form: json.form as WebForm, url: typeof json.url === "string" ? json.url : undefined };
  return {
    ok: false,
    status: res.status,
    code: typeof json.code === "string" ? json.code : undefined,
    errors: Array.isArray(json.errors) ? (json.errors as ApiError[]) : [],
  };
}

const JSON_HEADERS = { "Content-Type": "application/json" };

export async function listWebForms(): Promise<WebFormSummary[]> {
  const res = await authFetch("/api/web-forms", { cache: "no-store" });
  if (!res.ok) throw new Error(`web forms ${res.status}`);
  return ((await readJson(res)).forms as WebFormSummary[] | undefined) ?? [];
}

export async function createWebForm(name: string): Promise<WebFormResult> {
  return formResult(await authFetch("/api/web-forms", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ name }) }));
}

export async function getWebForm(id: string): Promise<{ form: WebForm; url: string } | null> {
  const res = await authFetch(`/api/web-forms/${encodeURIComponent(id)}`, { cache: "no-store" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`web form ${res.status}`);
  const json = await readJson(res);
  return { form: json.form as WebForm, url: String(json.url ?? "") };
}

export async function updateWebForm(id: string, patch: Record<string, unknown>): Promise<WebFormResult> {
  return formResult(await authFetch(`/api/web-forms/${encodeURIComponent(id)}`, {
    method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify(patch),
  }));
}

export async function deleteWebForm(id: string): Promise<boolean> {
  const res = await authFetch(`/api/web-forms/${encodeURIComponent(id)}`, { method: "DELETE" });
  return res.ok;
}

export async function listWebFormResponses(id: string, options: { status?: "open" | "finished"; cursor?: string | null } = {}):
  Promise<{ drafts: WebFormDraftRow[]; next: string | null }> {
  const query = new URLSearchParams();
  if (options.status) query.set("status", options.status);
  if (options.cursor) query.set("cursor", options.cursor);
  const res = await authFetch(`/api/web-forms/${encodeURIComponent(id)}/responses?${query}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`web form responses ${res.status}`);
  const json = await readJson(res);
  return { drafts: (json.drafts as WebFormDraftRow[] | undefined) ?? [], next: typeof json.next === "string" ? json.next : null };
}

/** Days finished answers with no contact are kept. */
export async function getWebFormSettings(): Promise<number> {
  const res = await authFetch("/api/web-forms/settings", { cache: "no-store" });
  if (!res.ok) throw new Error(`web form settings ${res.status}`);
  return Number((await readJson(res)).answer_retention_days);
}

/** 'invalid' when the server refuses the number, 'error' for anything else. */
export async function saveWebFormSettings(days: number): Promise<"saved" | "invalid" | "error"> {
  const res = await authFetch("/api/web-forms/settings", { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ answer_retention_days: days }) });
  return res.ok ? "saved" : res.status === 400 ? "invalid" : "error";
}

// ---- public (anonymous visitor) ----

export interface PublicForm { name: string; definition: FormDefinition; success_message: string | null }
export interface PublicError { field: string; code: string }
export type PublicResult<T> = { ok: true; status: number; data: T } | { ok: false; status: number; code: string; errors: PublicError[] };

async function publicCall<T>(path: string, init?: RequestInit): Promise<PublicResult<T>> {
  const res = await fetch(path, { cache: "no-store", ...init });
  const json = await readJson(res);
  if (res.ok) return { ok: true, status: res.status, data: json as T };
  return {
    ok: false,
    status: res.status,
    code: typeof json.code === "string" ? json.code : "error",
    errors: Array.isArray(json.errors) ? (json.errors as PublicError[]) : [],
  };
}

const base = (key: string) => `/api/public/forms/${encodeURIComponent(key)}`;

export const loadPublicForm = (key: string) => publicCall<PublicForm>(base(key));

export interface PublicCredential { token?: string; ref?: string }

/** The honeypot's value goes with every public call: a filled one makes the server answer without saving. */
export const openPublicDraft = (key: string, credential: PublicCredential, website = "") =>
  publicCall<{ token?: string; linked?: boolean; step: number; answers: Record<string, unknown> }>(`${base(key)}/draft`, {
    method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ ...credential, website }),
  });

export const savePublicStep = (key: string,
  body: PublicCredential & { screen: number; answers: Record<string, unknown>; finish?: boolean; website?: string }) =>
  publicCall<{ step: number; finished: boolean; after?: AfterFinish }>(`${base(key)}/step`, {
    method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ ...body, website: body.website ?? "" }),
  });

/**
 * The credential to save with after opening a draft: the server's answer decides. A token that came back (an anonymous
 * draft, also when the ref sent was not accepted) wins over the ref; an accepted ref stays the ref.
 */
export function draftCredential(opened: { token?: string; linked?: boolean }, sent: PublicCredential): PublicCredential {
  if (opened.token) return { token: opened.token };
  if (sent.ref && opened.linked !== false) return { ref: sent.ref };
  return sent.token ? { token: sent.token } : {};
}
