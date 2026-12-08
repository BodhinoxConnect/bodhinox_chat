// Platform console: Khaga Support customer tickets, read only (plan §13). Live headline stats come from
// the SOP support app (fetchSopStats, 60 s cache), and so do the ticket list (fetchSopTickets: keys,
// statuses, retest state, first names, test case id; 30 s cache) and the support team roster
// (fetchSopTeam, 30 s cache). Workspace names for live rows are joined from chat's own data by account id,
// through the platform role's functions only. Chat's own projection (support_conversations: key, status,
// assignee first name) gives the per-workspace counts and the fallback list and counts when the SOP app
// is unreachable. Staff emails in the roster are kept only for console roles with the 'support' permission. Link health shows the outbox (pending, failed, last delivery) and lets an
// operator retry a failed event (audited). No assignment, reply or status change: those happen only in
// the SOP app. Through the platform role's crm_platform_support_* functions only.

import { AuthError } from '@/lib/auth/errors';
import { getPlatformPrisma } from '@/lib/db/prisma';
import { linkConfig } from '@/lib/support/link/sign';
import { fetchSopStats, type SopStats } from '@/lib/support/link/stats';
import { fetchSopTeam, type SopTeamMember } from '@/lib/support/link/team';
import { fetchSopTickets, type SopRetestState } from '@/lib/support/link/tickets';
import { platformDbError, platformTenants } from './db';

export type TicketStatus = 'new' | 'open' | 'pending' | 'on_hold' | 'solved' | 'closed';

export type RetestState = SopRetestState;

export interface PlatformTicketRow {
  ticketKey: string; accountId: string; accountName: string | null; status: TicketStatus; assigneeName: string | null;
  openedAt: string | null; lastActivityAt: string;
  /** Live rows only (null from the projection): retest state and the retester's first name, the test case id. */
  retestState: RetestState | null; retesterName: string | null; testId: string | null;
}
export type PlatformSupportMember = SopTeamMember;
export interface PlatformTicketCounts {
  newUnassigned: number; open: number; pending: number; onHold: number; breaching: number | null; solvedToday: number;
  medianFirstResponseMin: number | null; csatPercent: number | null;
}
export interface PlatformSupportTickets {
  /** 'live': from the SOP app; 'projection': chat's own copy (SOP unreachable or the link is off). */
  source: 'live' | 'projection';
  counts: PlatformTicketCounts;
  workspaces: { accountId: string; accountName: string | null; open: number; breaching: number | null }[];
  /** Where the ticket list comes from: 'live' (the SOP app) or 'projection' (chat's own copy). */
  ticketsSource: 'live' | 'projection';
  tickets: PlatformTicketRow[];
  /** The SOP app's support team, or null when it is unreachable. email is null without the 'support' permission. */
  team: { members: PlatformSupportMember[]; generatedAt: string } | null;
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

/** Most workspaces looked up by id for live rows the projection does not name. */
const MAX_NAME_LOOKUPS = 50;

/** Names for workspace ids the projection did not cover, through crm_platform_tenants (exact id search). */
async function workspaceNames(ids: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  await Promise.all(ids.slice(0, MAX_NAME_LOOKUPS).map(async (id) => {
    try {
      const [row] = await platformTenants({ search: id, limit: 1 });
      if (row && row.accountId === id) found.set(id, row.name);
    } catch {
      // The row keeps its id; the console shows it instead of a name.
    }
  }));
  return found;
}

export async function loadPlatformSupportTickets(env: Record<string, string | undefined> = process.env,
  { includeEmails = false }: { includeEmails?: boolean } = {}): Promise<PlatformSupportTickets> {
  const db = getPlatformPrisma();
  const [projectionRows, healthRows, live, liveTickets, liveTeam] = await Promise.all([
    call(() => db.$queryRaw<{ t: Record<string, unknown> }[]>`SELECT crm_platform_support_tickets(200) AS t`),
    call(() => db.$queryRaw<{ h: Record<string, unknown> }[]>`SELECT crm_platform_support_link_health() AS h`),
    fetchSopStats(env),
    fetchSopTickets(env),
    fetchSopTeam(env),
  ]);
  const p = projectionRows[0].t;
  const h = healthRows[0].h;
  const names = new Map<string, string>();
  const projectionWorkspaces = ((p.workspaces ?? []) as Record<string, unknown>[]).map((w) => {
    names.set(String(w.account_id), String(w.name));
    return { accountId: String(w.account_id), accountName: String(w.name), open: num(w.open), breaching: null };
  });
  const projectionTickets: PlatformTicketRow[] = ((p.tickets ?? []) as Record<string, unknown>[]).map((r) => {
    names.set(String(r.account_id), String(r.account_name));
    return {
      ticketKey: String(r.ticket_key), accountId: String(r.account_id), accountName: String(r.account_name),
      status: String(r.ticket_status ?? 'new') as TicketStatus, assigneeName: (r.assignee_name as string | null) ?? null,
      openedAt: isoOrNull(r.handed_off_at), lastActivityAt: isoOrNull(r.last_message_at) ?? new Date(0).toISOString(),
      retestState: null, retesterName: null, testId: null,
    };
  });
  let tickets = projectionTickets;
  if (liveTickets) {
    const missing = [...new Set(liveTickets.tickets.map((r) => r.accountId))].filter((id) => !names.has(id));
    for (const [id, name] of await workspaceNames(missing)) names.set(id, name);
    tickets = liveTickets.tickets.map((r) => ({
      ticketKey: r.ticketKey, accountId: r.accountId, accountName: names.get(r.accountId) ?? null, status: r.status,
      assigneeName: r.assigneeName, openedAt: r.createdAt, lastActivityAt: r.updatedAt,
      retestState: r.retestState, retesterName: r.retesterName, testId: r.testId,
    }));
  }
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
    ticketsSource: liveTickets ? 'live' : 'projection',
    tickets,
    team: liveTeam ? {
      generatedAt: liveTeam.generatedAt,
      members: liveTeam.members.map((m) => ({ ...m, email: includeEmails ? m.email : null })),
    } : null,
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
