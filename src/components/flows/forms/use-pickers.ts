"use client";

// Workspace lists the flow forms pick from. Each loads once per form
// mount and falls back to an empty list, leaving manual entry possible.

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/data/client";
import { authFetch } from "@/lib/auth/client";
import { loadFlowTags, type FlowTag } from "../load-tags";
import { isOwnScope } from "@/lib/channels/capabilities";
import type { FlowChannelScope } from "@/lib/flows/types";
import type { TemplateKind } from "@/types";
import { templateSendRefusal } from "@/lib/whatsapp/template-send-params";

export interface FlowCustomField {
  id: string;
  field_name: string;
}

const WAITING: never[] = [];
const FAILED: never[] = [];
/** Whether a list from these hooks is still on its way, so "nothing here" is not said too soon. */
export const stillLoading = (items: readonly unknown[]) => items === WAITING;
/** Whether that list could not be read: it is empty then, and must not be called missing or "none yet". */
export const loadFailed = (items: readonly unknown[]) => items === FAILED;

function useLoaded<T>(load: () => Promise<T[]>): T[] {
  const [items, setItems] = useState<T[]>(WAITING);
  useEffect(() => {
    let cancelled = false;
    load().then((loaded) => !cancelled && setItems(loaded)).catch(() => { if (!cancelled) setItems(FAILED); });
    return () => {
      cancelled = true;
    };
  }, [load]);
  return items;
}

async function loadCustomFields(): Promise<FlowCustomField[]> {
  try {
    const { data, error } = await createClient().from<FlowCustomField>("custom_fields").select("id,field_name").order("field_name");
    return error ? [] : data ?? [];
  } catch {
    return [];
  }
}

// Every step on a canvas names its tag; they share one load (refreshed after 30 seconds).
let sharedTags: { at: number; promise: Promise<FlowTag[]> } | null = null;
function loadSharedTags(): Promise<FlowTag[]> {
  if (!sharedTags || Date.now() - sharedTags.at > 30_000) sharedTags = { at: Date.now(), promise: loadFlowTags() };
  return sharedTags.promise;
}

/** Tag id → name, for step summaries ("Add tag VIP", never a raw id). */
export function useTagNames(): ReadonlyMap<string, string> {
  const tags = useLoaded(loadSharedTags);
  return useMemo(() => new Map(tags.map((tag) => [tag.id, tag.name])), [tags]);
}

/** The workspace's tags; `TagSelect` shows them for one choice. */
export function useUserTags(): FlowTag[] {
  return useLoaded(loadFlowTags);
}

export function useCustomFields(): FlowCustomField[] {
  return useLoaded(loadCustomFields);
}

export interface FlowTemplate {
  id: string;
  name: string;
  language: string | null;
  /** MARKETING or UTILITY. */
  category?: string | null;
  body_text: string;
  header_type: string | null;
  header_content: string | null;
  header_media_url: string | null;
  buttons: Array<{ type: string; text: string; url?: string; example?: string }> | null;
  template_kind?: TemplateKind | null;
  cards?: Array<{ header_media_url?: string; body_text: string; buttons?: Array<{ type: string; url?: string }> }> | null;
  lto?: { text: string; has_expiration: boolean } | null;
  message_send_ttl_seconds?: number | null;
}

/**
 * Whether a flow can send this template: the step fills body values,
 * quick-reply payloads, a location, an offer window, a coupon and card
 * body values, so a header value, a media header (or card) without a
 * stored file, or a URL button with a value would fail on every send.
 * Authentication templates need a code typed per person and are never
 * offered (the engine refuses them too).
 */
export function templateFlowSendable(t: FlowTemplate): boolean {
  if (templateSendRefusal(t, "flow")) return false;
  if (t.header_type === "text" && /\{\{\s*\d+\s*\}\}/.test(t.header_content ?? "")) return false;
  if ((t.header_type === "image" || t.header_type === "video" || t.header_type === "document") && !t.header_media_url) return false;
  if (t.template_kind === "carousel" && (t.cards ?? []).some((c) => !c.header_media_url || (c.buttons ?? []).some((b) => b.type === "URL" && /\{\{/.test(b.url ?? "")))) return false;
  return !(t.buttons ?? []).some((b) => b.type === "URL" && /\{\{/.test(b.url ?? ""));
}

export interface FlowSummary {
  id: string;
  name: string;
  status: string;
  /** Which channels the flow runs on (go-live.ts warns about an Instagram flow handing over to a WhatsApp one). */
  channel_scope?: FlowChannelScope | null;
}

export interface FlowMember {
  user_id: string;
  full_name: string;
  role: string;
}

async function loadApprovedTemplates(): Promise<FlowTemplate[]> {
  try {
    const { data, error } = await createClient().from<FlowTemplate>("message_templates")
      .select("id,name,language,category,body_text,header_type,header_content,header_media_url,buttons,template_kind,cards,lto,message_send_ttl_seconds").eq("status", "APPROVED").order("name");
    return error ? [] : data ?? [];
  } catch {
    return [];
  }
}

async function loadFlows(): Promise<FlowSummary[]> {
  try {
    const { data, error } = await createClient().from<FlowSummary>("flows").select("id,name,status,channel_scope").order("name");
    return error ? [] : data ?? [];
  } catch {
    return [];
  }
}

async function loadMembers(): Promise<FlowMember[]> {
  try {
    const res = await authFetch("/api/account/members", { cache: "no-store" });
    if (!res.ok) return [];
    const json = (await res.json()) as { members?: FlowMember[] };
    return (json.members ?? []).filter((m) => m.role !== "viewer");
  } catch {
    return [];
  }
}

const loadSendableTemplates = async () => (await loadApprovedTemplates()).filter(templateFlowSendable);
const loadQuickReplyTemplates = async () =>
  (await loadApprovedTemplates()).filter((t) => (t.buttons ?? []).some((b) => b.type === "QUICK_REPLY"));

/** Approved templates a flow can send (see templateFlowSendable): Meta refuses anything unapproved. */
export function useApprovedTemplates(): FlowTemplate[] {
  return useLoaded(loadSendableTemplates);
}

/** Approved templates with quick-reply buttons, whoever sends them (a broadcast, say). */
export function useQuickReplyTemplates(): FlowTemplate[] {
  return useLoaded(loadQuickReplyTemplates);
}

async function loadIceBreakers(): Promise<string[]> {
  try {
    const res = await authFetch("/api/whatsapp/ice-breakers", { cache: "no-store" });
    if (!res.ok) return [];
    const json = (await res.json()) as { prompts?: string[] };
    return json.prompts ?? [];
  } catch {
    return [];
  }
}

/** The number's ice breakers, offered as exact keywords. */
export function useIceBreakers(): string[] {
  return useLoaded(loadIceBreakers);
}

export function useFlowList(): FlowSummary[] {
  return useLoaded(loadFlows);
}

/**
 * The flows a step of a `scope` flow can start (left-e, v2.3-g): website chat flows start only from website chat, Messenger
 * flows only from Messenger, and nothing else starts there. The saved target stays listed, so its name still shows.
 */
export function startableFlows(flows: readonly FlowSummary[], scope: FlowChannelScope, savedId: string): FlowSummary[] {
  const own = (value: unknown) => (isOwnScope(value) ? value : null);
  return flows.filter((f) => f.id === savedId || own(f.channel_scope) === own(scope));
}

/** A pipeline stage, with its pipeline, for the deal actions. */
export interface FlowPipelineStage { id: string; name: string; pipeline_id: string }

async function loadPipelines(): Promise<NamedItem[]> {
  try {
    const { data, error } = await createClient().from<NamedItem>("pipelines").select("id,name").order("name");
    return error ? [] : data ?? [];
  } catch {
    return [];
  }
}

async function loadPipelineStages(): Promise<FlowPipelineStage[]> {
  try {
    const { data, error } = await createClient().from<FlowPipelineStage>("pipeline_stages").select("id,name,pipeline_id").order("position");
    return error ? [] : data ?? [];
  } catch {
    return [];
  }
}

/** The workspace's pipelines (Create deal / Move deal stage). */
export function usePipelines(): NamedItem[] {
  return useLoaded(loadPipelines);
}

/** Every pipeline stage of the workspace, in board order. */
export function usePipelineStages(): FlowPipelineStage[] {
  return useLoaded(loadPipelineStages);
}

/** Members who can own a conversation (viewers cannot). */
export function useAssignableMembers(): FlowMember[] {
  return useLoaded(loadMembers);
}

/** A named item (segment, conversion event type, sequence) loaded from an API list. */
export interface NamedItem {
  id: string;
  name: string;
}

/** Reads `[{id, name}]` from the first array under one of `keys` in a JSON body. */
export function namedItems(json: unknown, keys: readonly string[]): NamedItem[] {
  const body = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  const list = keys.map((k) => body[k]).find(Array.isArray) as unknown[] | undefined;
  return (list ?? []).filter((item): item is NamedItem => {
    const i = item as Record<string, unknown> | null;
    return !!i && typeof i.id === "string" && typeof i.name === "string";
  }).map(({ id, name }) => ({ id, name }));
}

function loadNamed(url: string, keys: readonly string[]) {
  return async (): Promise<NamedItem[]> => {
    try {
      const res = await authFetch(url, { cache: "no-store" });
      return res.ok ? namedItems(await res.json(), keys) : [];
    } catch {
      return [];
    }
  };
}

const loadSegments = loadNamed("/api/segments", ["segments"]);
// Stage 5 lists owned by 5F (conversion event types) and 5H (sequences); empty until those routes exist.
const loadConversionEventTypes = async () =>
  (await loadNamed("/api/account/conversion-events", ["event_types", "conversion_events", "types"])()).filter(Boolean);
const loadSequences = loadNamed("/api/sequences", ["sequences"]);

const loadTeams = loadNamed("/api/teams", ["teams"]);

/** The workspace's teams ("Create ticket"). */
export function useTeamList(): NamedItem[] {
  return useLoaded(loadTeams);
}

/** Saved segments (tenant-scoped by the segments route). */
export function useSegments(): NamedItem[] {
  return useLoaded(loadSegments);
}

/** The workspace's conversion event types (Settings › Conversion events). */
export function useConversionEventTypes(): NamedItem[] {
  return useLoaded(loadConversionEventTypes);
}

/** The workspace's sequences (Instagram). */
export function useSequences(): NamedItem[] {
  return useLoaded(loadSequences);
}

export interface PublishedForm {
  id: string;
  name: string;
  status: string;
}

/** Forms come from the forms API: the table has no browser resource. Throws when they cannot be read (loadFailed). */
export async function loadPublishedForms(): Promise<PublishedForm[]> {
  const res = await authFetch("/api/whatsapp/forms", { cache: "no-store" });
  if (!res.ok) throw new Error("forms_unavailable");
  const json = (await res.json()) as { forms?: PublishedForm[] };
  return (json.forms ?? []).filter((f) => f.status === "published");
}

/** Published WhatsApp forms: Meta sends nothing else. Ask stillLoading and loadFailed before calling one missing. */
export function usePublishedForms(): PublishedForm[] {
  return useLoaded(loadPublishedForms);
}
