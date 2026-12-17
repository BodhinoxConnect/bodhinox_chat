// Console announcements (permission 'announcements', super_admin only) and the console Overview's
// "Near a limit" list (permission 'read'), through the platform role's crm_platform_* functions
// (migration 20270102000000_usage_alerts_announcements). The admin email passed down is the
// session-verified one, never a request field. Announcement text is plain text: it is stored and
// shown as typed, never parsed as HTML or markdown; the optional link must be https.

import { AuthError } from '@/lib/auth/errors';
import { getPlatformPrisma } from '@/lib/db/prisma';
import type { PlatformAdmin } from '@/types/platform';
import { platformDbError } from './db';

export const ANNOUNCEMENT_LIMITS = { title: 80, body: 300, link: 500, reason: { min: 10, max: 500 }, plans: 20 } as const;
export type AnnouncementStatus = 'scheduled' | 'active' | 'ended';

export interface PlatformAnnouncement {
  id: string;
  title: string;
  body: string | null;
  link: string | null;
  /** null: every plan. */
  audience: string[] | null;
  startsAt: string;
  endsAt: string;
  dismissible: boolean;
  createdByEmail: string;
  createdAt: string;
  endedAt: string | null;
  endedByEmail: string | null;
  status: AnnouncementStatus;
}

export interface AnnouncementInput {
  title: string;
  body: string | null;
  link: string | null;
  audience: string[] | null;
  startsAt: Date | null;
  endsAt: Date;
  dismissible: boolean;
  reason: string;
}

export interface NearLimitRow { accountId: string; workspaceName: string; limitKey: string; used: number; cap: number }

/** Refusals raised by the announcement functions (the shared codes go through platformDbError). */
const OWN_ERRORS: Record<string, number> = { invalid_announcement: 400, unknown_announcement: 404 };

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

const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const PLAN_ID = /^[a-z][a-z0-9_]{0,39}$/;

/** An https link with a host, as typed; null when empty; undefined when not acceptable. */
export function announcementLink(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const link = value.trim();
  if (!link) return null;
  if (link.length > ANNOUNCEMENT_LIMITS.link || /\s/.test(link) || CONTROL.test(link)) return undefined;
  try {
    const url = new URL(link);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return undefined;
    if (!/^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?([/?#]|$)/.test(link)) return undefined;
  } catch {
    return undefined;
  }
  return link;
}

const date = (value: unknown): Date | null | undefined => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 40) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

/**
 * The create body: { title, body?, link?, audience: 'all' | string[], startsAt?, endsAt, dismissible,
 * reason }, or null when invalid. Text is trimmed and kept as plain text (line breaks in the body only).
 * The database repeats every check.
 */
export function parseAnnouncementInput(raw: unknown): AnnouncementInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  const allowed = ['title', 'body', 'link', 'audience', 'startsAt', 'endsAt', 'dismissible', 'reason'];
  if (Object.keys(b).some((k) => !allowed.includes(k))) return null;
  if (typeof b.title !== 'string' || typeof b.reason !== 'string' || typeof b.dismissible !== 'boolean') return null;
  const title = b.title.trim();
  if (!title || title.length > ANNOUNCEMENT_LIMITS.title || CONTROL.test(title) || /[\r\n]/.test(title)) return null;
  let body: string | null = null;
  if (b.body !== undefined && b.body !== null) {
    if (typeof b.body !== 'string') return null;
    body = b.body.replace(/\r\n?/g, '\n').trim() || null;
    if (body && (body.length > ANNOUNCEMENT_LIMITS.body || CONTROL.test(body))) return null;
  }
  const link = announcementLink(b.link);
  if (link === undefined) return null;
  let audience: string[] | null;
  if (b.audience === 'all') audience = null;
  else if (Array.isArray(b.audience) && b.audience.length >= 1 && b.audience.length <= ANNOUNCEMENT_LIMITS.plans
    && b.audience.every((p) => typeof p === 'string' && PLAN_ID.test(p))) audience = [...new Set(b.audience as string[])];
  else return null;
  const startsAt = date(b.startsAt);
  const endsAt = date(b.endsAt);
  if (startsAt === undefined || !endsAt) return null;
  if (endsAt.getTime() <= Math.max(Date.now(), startsAt?.getTime() ?? 0)) return null;
  const reason = b.reason.trim();
  if (reason.length < ANNOUNCEMENT_LIMITS.reason.min || reason.length > ANNOUNCEMENT_LIMITS.reason.max) return null;
  return { title, body, link, audience, startsAt, endsAt, dismissible: b.dismissible, reason };
}

/** The end-early body: { reason } (10..500 characters), or null. */
export function parseEndAnnouncement(raw: unknown): { reason: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  if (Object.keys(b).some((k) => k !== 'reason') || typeof b.reason !== 'string') return null;
  const reason = b.reason.trim();
  return reason.length >= ANNOUNCEMENT_LIMITS.reason.min && reason.length <= ANNOUNCEMENT_LIMITS.reason.max ? { reason } : null;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v));

function toAnnouncement(row: Record<string, unknown>): PlatformAnnouncement {
  return {
    id: String(row.id),
    title: String(row.title),
    body: (row.body as string | null) ?? null,
    link: (row.link as string | null) ?? null,
    audience: Array.isArray(row.audience) ? (row.audience as string[]) : null,
    startsAt: iso(row.starts_at),
    endsAt: iso(row.ends_at),
    dismissible: row.dismissible === true,
    createdByEmail: String(row.created_by_email),
    createdAt: iso(row.created_at),
    endedAt: isoOrNull(row.ended_at),
    endedByEmail: (row.ended_by_email as string | null) ?? null,
    status: row.status as AnnouncementStatus,
  };
}

export async function listAnnouncements(limit = 100): Promise<PlatformAnnouncement[]> {
  const rows = await call((db) => db.$queryRaw<{ list: Record<string, unknown>[] }[]>`SELECT crm_platform_announcements(${limit}::int) AS list`);
  return (rows[0]?.list ?? []).map(toAnnouncement);
}

/** Creates one announcement and its platform audit row in one transaction. */
export async function createAnnouncement(admin: PlatformAdmin, input: AnnouncementInput): Promise<PlatformAnnouncement> {
  const rows = await call((db) => db.$queryRaw<{ row: Record<string, unknown> }[]>`
    SELECT crm_platform_announcement_create(${admin.email}::text, ${input.reason}::text, ${input.title}::text, ${input.body}::text,
      ${input.link}::text, ${input.audience}::text[], ${input.startsAt}::timestamptz, ${input.endsAt}::timestamptz, ${input.dismissible}::boolean) AS row`);
  return toAnnouncement(rows[0].row);
}

/** Ends an announcement now (audited); already ended changes nothing. */
export async function endAnnouncement(admin: PlatformAdmin, id: string, reason: string): Promise<{ changed: boolean; announcement: PlatformAnnouncement }> {
  const rows = await call((db) => db.$queryRaw<{ result: { changed: boolean; announcement: Record<string, unknown> } }[]>`
    SELECT crm_platform_announcement_end(${admin.email}::text, ${reason}::text, ${id}::uuid) AS result`);
  return { changed: rows[0].result.changed === true, announcement: toAnnouncement(rows[0].result.announcement) };
}

/**
 * Workspaces at 80% or more of a finite limit (armed usage alerts): workspace, limit, used and cap only. A workspace
 * may choose lower alert levels (v1.3-e); those rows are left out. The query sorts fullest first, so none is missed.
 */
export async function nearLimits(limit = 50): Promise<NearLimitRow[]> {
  const rows = await call((db) => db.$queryRaw<{ account_id: string; workspace_name: string; limit_key: string; used: bigint; cap: bigint }[]>`
    SELECT account_id::text AS account_id, workspace_name, limit_key, used, cap FROM crm_platform_near_limits(${limit}::int)`);
  return rows.filter((r) => Number(r.used) * 100 >= Number(r.cap) * 80).map((r) => ({ accountId: r.account_id, workspaceName: r.workspace_name, limitKey: r.limit_key, used: Number(r.used), cap: Number(r.cap) }));
}
