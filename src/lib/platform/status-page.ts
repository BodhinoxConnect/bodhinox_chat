// Console status page (v1.4-n; permission 'announcements', super_admin only) through the platform role's
// crm_platform_status_* functions (migration 20270224100010_status_page_functions). The admin email passed down is the
// session-verified one, never a request field. Text is plain text, stored and shown as typed. `version` is the one the admin
// saw: a stale or repeated call is refused (409 stale_version), so nothing is posted or emailed twice.

import { AuthError } from '@/lib/auth/errors';
import { getPlatformPrisma } from '@/lib/db/prisma';
import { IMPACTS, PHASES, STATUS_COMPONENTS, STATUS_LIMITS, type Impact, type Phase, type StatusComponent } from '@/lib/status/model';
import type { PlatformAdmin } from '@/types/platform';
import { platformDbError } from './db';

export interface PlatformIncidentUpdate {
  id: string;
  phase: Phase;
  impact: Impact;
  body: string;
  notify: boolean;
  createdByEmail: string;
  createdAt: string;
  /** Emails of this update. unclear: it may have arrived; never sent again. */
  emails: { queued: number; sent: number; unclear: number; failed: number; skipped: number };
}
export interface PlatformIncident {
  id: string;
  title: string;
  components: StatusComponent[];
  impact: Impact;
  phase: Phase;
  startedAt: string;
  /** null: a draft, seen only here. */
  publishedAt: string | null;
  resolvedAt: string | null;
  version: number;
  createdByEmail: string;
  /** Newest first. */
  updates: PlatformIncidentUpdate[];
}
export interface IncidentDraft { title: string; components: StatusComponent[]; impact: Impact; startedAt: Date | null; body: string }
export interface IncidentPost { version: number; phase: Phase; impact: Impact; components: StatusComponent[]; body: string; notify: boolean }

/** Refusals raised by the status functions (stale_version goes through platformDbError). */
const OWN_ERRORS: Record<string, number> = { unknown_incident: 404, invalid_incident: 400, incident_not_draft: 409, incident_not_open: 409 };

async function call<T>(run: (db: ReturnType<typeof getPlatformPrisma>) => Promise<T>): Promise<T> {
  try {
    return await run(getPlatformPrisma());
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const own = Object.keys(OWN_ERRORS).find((code) => new RegExp(`\\b${code}\\b`).test(message));
    if (own) throw new AuthError(own, OWN_ERRORS[own], own);
    return platformDbError(error);
  }
}

/** Control characters except the line break. */
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/;

function fields(raw: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return Object.keys(raw).every((k) => allowed.includes(k)) ? raw as Record<string, unknown> : null;
}
const versionOf = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 2_147_483_647 ? v : null);
const impactOf = (v: unknown) => IMPACTS.find((x) => x === v) ?? null;
const componentsOf = (v: unknown): StatusComponent[] | null =>
  Array.isArray(v) && v.length >= 1 && v.length <= STATUS_COMPONENTS.length && v.every((x) => (STATUS_COMPONENTS as readonly unknown[]).includes(x))
    ? [...new Set(v as StatusComponent[])] : null;
function bodyOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const text = v.replace(/\r\n?/g, '\n').trim();
  return text && text.length <= STATUS_LIMITS.body && !CONTROL.test(text) ? text : null;
}

const DRAFT_KEYS = ['title', 'components', 'impact', 'startedAt', 'body'];
function draftOf(b: Record<string, unknown>): IncidentDraft | null {
  if (typeof b.title !== 'string') return null;
  const title = b.title.trim();
  if (title.length < STATUS_LIMITS.titleMin || title.length > STATUS_LIMITS.title || CONTROL.test(title) || title.includes('\n')) return null;
  let startedAt: Date | null = null;
  if (b.startedAt !== undefined && b.startedAt !== null) {
    if (typeof b.startedAt !== 'string' || b.startedAt.length > 40) return null;
    startedAt = new Date(b.startedAt);
    if (Number.isNaN(startedAt.getTime())) return null;
  }
  const components = componentsOf(b.components), impact = impactOf(b.impact), body = bodyOf(b.body);
  return components && impact && body ? { title, components, impact, startedAt, body } : null;
}

/** A new draft: { title, components, impact, startedAt?, body }, or null when invalid. The database repeats every check. */
export function parseIncidentDraft(raw: unknown): IncidentDraft | null {
  const b = fields(raw, DRAFT_KEYS);
  return b && draftOf(b);
}
/** A changed draft: the same fields and the version. */
export function parseIncidentEdit(raw: unknown): (IncidentDraft & { version: number }) | null {
  const b = fields(raw, [...DRAFT_KEYS, 'version']);
  const version = b && versionOf(b.version), draft = b && draftOf(b);
  return version && draft ? { ...draft, version } : null;
}
export function parseIncidentPublish(raw: unknown): { version: number; notify: boolean } | null {
  const b = fields(raw, ['version', 'notify']);
  const version = b && versionOf(b.version);
  return version && typeof b?.notify === 'boolean' ? { version, notify: b.notify } : null;
}
export function parseIncidentDiscard(raw: unknown): { version: number } | null {
  const b = fields(raw, ['version']);
  const version = b && versionOf(b.version);
  return version ? { version } : null;
}
export function parseIncidentPost(raw: unknown): IncidentPost | null {
  const b = fields(raw, ['version', 'phase', 'impact', 'components', 'body', 'notify']);
  if (!b) return null;
  const version = versionOf(b.version), phase = PHASES.find((x) => x === b.phase), impact = impactOf(b.impact);
  const components = componentsOf(b.components), body = bodyOf(b.body);
  return version && phase && impact && components && body && typeof b.notify === 'boolean'
    ? { version, phase, impact, components, body, notify: b.notify } : null;
}

type Json = Record<string, unknown>;
const toIncident = (r: Json): PlatformIncident => ({
  id: String(r.id), title: String(r.title), components: r.components as StatusComponent[], impact: r.impact as Impact, phase: r.phase as Phase,
  startedAt: String(r.started_at), publishedAt: (r.published_at as string | null) ?? null, resolvedAt: (r.resolved_at as string | null) ?? null,
  version: Number(r.version), createdByEmail: String(r.created_by_email),
  updates: (r.updates as Json[]).map((u) => ({
    id: String(u.id), phase: u.phase as Phase, impact: u.impact as Impact, body: String(u.body), notify: u.notify === true,
    createdByEmail: String(u.created_by_email), createdAt: String(u.created_at), emails: u.emails as PlatformIncidentUpdate['emails'],
  })),
});

export async function listIncidents(limit = 100): Promise<{ incidents: PlatformIncident[]; subscriberCount: number }> {
  const [row] = await call((db) => db.$queryRaw<{ r: { incidents: Json[]; subscriber_count: number } }[]>`
    SELECT crm_platform_status_incidents(${limit}::int) AS r`);
  return { incidents: row.r.incidents.map(toIncident), subscriberCount: Number(row.r.subscriber_count) };
}

/** Saves a new draft, or the changed draft `edit` names. Nothing is public yet. */
export async function saveIncident(admin: PlatformAdmin, draft: IncidentDraft, edit: { id: string; version: number } | null = null): Promise<PlatformIncident> {
  const [row] = await call((db) => db.$queryRaw<{ r: Json }[]>`
    SELECT crm_platform_status_incident_save(${admin.email}::text, ${edit?.id ?? null}::uuid, ${edit?.version ?? null}::int, ${draft.title}::text,
      ${draft.components}::text[], ${draft.impact}::text, ${draft.startedAt}::timestamptz, ${draft.body}::text) AS r`);
  return toIncident(row.r);
}

export async function publishIncident(admin: PlatformAdmin, id: string, input: { version: number; notify: boolean }): Promise<PlatformIncident> {
  const [row] = await call((db) => db.$queryRaw<{ r: Json }[]>`
    SELECT crm_platform_status_incident_publish(${admin.email}::text, ${id}::uuid, ${input.version}::int, ${input.notify}::boolean) AS r`);
  return toIncident(row.r);
}

export async function postIncidentUpdate(admin: PlatformAdmin, id: string, input: IncidentPost): Promise<PlatformIncident> {
  const [row] = await call((db) => db.$queryRaw<{ r: Json }[]>`
    SELECT crm_platform_status_incident_post(${admin.email}::text, ${id}::uuid, ${input.version}::int, ${input.phase}::text, ${input.impact}::text,
      ${input.components}::text[], ${input.body}::text, ${input.notify}::boolean) AS r`);
  return toIncident(row.r);
}

export async function discardIncident(admin: PlatformAdmin, id: string, version: number): Promise<void> {
  await call((db) => db.$executeRaw`SELECT crm_platform_status_incident_discard(${admin.email}::text, ${id}::uuid, ${version}::int)`);
}
