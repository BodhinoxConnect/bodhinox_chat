// Platform console: Khaga Support customer tickets, read only (plan §13). Live headline stats come from
// the SOP support app (fetchSopStats, 60 s cache); chat's own projection (support_conversations: key,
// status, assignee first name) gives the ticket list, per-workspace counts and the fallback counts when
// the SOP app is unreachable. Link health shows the outbox (pending, failed, last delivery) and lets an
// operator retry a failed event (audited). No assignment, reply or status change: those happen only in
// the SOP app. Through the platform role's crm_platform_support_* functions only.

import { AuthError } from '@/lib/auth/errors';
import { getPlatformPrisma } from '@/lib/db/prisma';
import { linkConfig } from '@/lib/support/link/sign';
import { fetchSopStats, type SopStats } from '@/lib/support/link/stats';
import { platformDbError } from './db';

export type TicketStatus = 'new' | 'open' | 'pending' | 'on_hold' | 'solved' | 'closed';

export interface PlatformTicketRow {
  ticketKey: string; accountId: string; accountName: string; status: TicketStatus; assigneeName: string | null;
  openedAt: string | null; lastActivityAt: string;
}
export interface PlatformTicketCounts {
  newUnassigned: number; open: number; pending: number; onHold: number; breaching: number | null; solvedToday: number;
  medianFirstResponseMin: number | null; csatPercent: number | null;
}
export interface PlatformSupportTickets {
  /** 'live': from the SOP app; 'projection': chat's own copy (SOP unreachable or the link is off). */
  source: 'live' | 'projection';
  counts: PlatformTicketCounts;
  workspaces: { accountId: string; accountName: string | null; open: number; breaching: number | null }[];
  tickets: PlatformTicketRow[];
  /** https://support.bodhinoxconnect.in/support/tickets/ (Open in Support), or null when not configured. */
  supportTicketUrl: string | null;
  link: {
    inbound: boolean; outbound: boolean; pending: number; failed: number; oldestPendingAt: string | null;
    lastDeliveredAt: string | null; lastReceivedAt: string | null;
    failedEvents: { id: string; kind: string; accountId: string; accountName: string | null; attempts: number; lastError: string | null;
      createdAt: string }[];
  };
}

const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : Number(v ?? 0));
const isoOrNull = (v: unknown): string | null => (v == null ? null : new Date(String(v)).toISOString());

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    return platformDbError(error);
  }
}

export async function loadPlatformSupportTickets(env: Record<string, string | undefined> = process.env): Promise<PlatformSupportTickets> {
  const db = getPlatformPrisma();
  const [projectionRows, healthRows, live] = await Promise.all([
    call(() => db.$queryRaw<{ t: Record<string, unknown> }[]>`SELECT crm_platform_support_tickets(100) AS t`),
    call(() => db.$queryRaw<{ h: Record<string, unknown> }[]>`SELECT crm_platform_support_link_health() AS h`),
    fetchSopStats(env),
  ]);
  const p = projectionRows[0].t;
  const h = healthRows[0].h;
  const names = new Map<string, string>();
  const projectionWorkspaces = ((p.workspaces ?? []) as Record<string, unknown>[]).map((w) => {
    names.set(String(w.account_id), String(w.name));
    return { accountId: String(w.account_id), accountName: String(w.name), open: num(w.open), breaching: null };
  });
  const tickets = ((p.tickets ?? []) as Record<string, unknown>[]).map((r) => {
    names.set(String(r.account_id), String(r.account_name));
    return {
      ticketKey: String(r.ticket_key), accountId: String(r.account_id), accountName: String(r.account_name),
      status: String(r.ticket_status ?? 'new') as TicketStatus, assigneeName: (r.assignee_name as string | null) ?? null,
      openedAt: isoOrNull(r.handed_off_at), lastActivityAt: isoOrNull(r.last_message_at) ?? new Date(0).toISOString(),
    };
  });
  const cfg = linkConfig(env);
  const fromLive = (s: SopStats): PlatformTicketCounts => ({
    newUnassigned: s.new_unassigned, open: s.open, pending: s.pending, onHold: s.on_hold, breaching: s.breaching,
    solvedToday: s.solved_today, medianFirstResponseMin: s.median_first_response_7d_min, csatPercent: s.csat_pct_30d,
  });
  return {
    source: live ? 'live' : 'projection',
    counts: live ? fromLive(live) : {
      newUnassigned: num(p.new_unassigned), open: num(p.open), pending: num(p.pending), onHold: num(p.on_hold), breaching: null,
      solvedToday: num(p.solved_today), medianFirstResponseMin: null, csatPercent: p.csat_pct_30d == null ? null : num(p.csat_pct_30d),
    },
    workspaces: live
      ? live.workspaces.map((w) => ({ accountId: w.account_id, accountName: names.get(w.account_id) ?? null, open: w.open, breaching: w.breaching }))
      : projectionWorkspaces,
    tickets,
    supportTicketUrl: cfg.supportUrl ? `${cfg.supportUrl}/support/tickets/` : null,
    link: {
      inbound: cfg.inbound, outbound: cfg.outbound, pending: num(h.pending), failed: num(h.failed),
      oldestPendingAt: isoOrNull(h.oldest_pending_at), lastDeliveredAt: isoOrNull(h.last_delivered_at), lastReceivedAt: isoOrNull(h.last_received_at),
      failedEvents: ((h.failed_events ?? []) as Record<string, unknown>[]).map((f) => ({
        id: String(f.id), kind: String(f.kind), accountId: String(f.account_id), accountName: (f.account_name as string | null) ?? null,
        attempts: num(f.attempts), lastError: (f.last_error as string | null) ?? null, createdAt: isoOrNull(f.created_at)!,
      })),
    },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Puts one failed link event back in the queue (audited in SQL). 404 not_found; 409 not_failed. */
export async function retrySupportLinkEvent(adminEmail: string, id: string): Promise<void> {
  if (!UUID.test(id)) throw new AuthError('Not found', 404, 'not_found');
  const rows = await call(() => getPlatformPrisma().$queryRaw<{ outcome: string }[]>`
    SELECT crm_platform_support_link_retry(${id.toLowerCase()}::uuid, ${adminEmail}) AS outcome`);
  const outcome = rows[0]?.outcome;
  if (outcome === 'retried') return;
  if (outcome === 'not_failed') throw new AuthError('not_failed', 409, 'not_failed');
  throw new AuthError('Not found', 404, 'not_found');
}
