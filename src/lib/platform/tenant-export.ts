// Subscribers CSV export (POST /api/platform/tenants/export). The same rows and filters as the Subscribers list,
// limited to account facts: workspace name and id, owner name and email, plan name, subscription state and status,
// dates, and channel and member counts. Never usage, message content, contacts, tokens or revenue. Every cell is
// quoted and formula-neutralised (csvCell); the file starts with a UTF-8 BOM. Each export is recorded in the
// platform audit trail (filters and row count) before the file is returned, and is rate limited per admin.
// Server only.

import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { csvCell } from '@/lib/audience/csv-cell';
import { checkRateLimit } from '@/lib/rate-limit';
import { TENANT_STATE_FILTERS, type PlatformAdmin, type PlatformTenantRow } from '@/types/platform';
import { hashRequestIp, recordPlatformAudit } from './audit';
import { platformPlans, platformTenants, type KeysetCursor } from './db';

/** At most this many workspaces per file (100 pages of the list). */
export const MAX_EXPORT_ROWS = 10_000;
const PAGE = 100;

/** Request body: the list's filters. Unknown keys are refused. */
const exportSchema = z.strictObject({
  search: z.string().trim().max(200).nullable().optional(),
  state: z.enum(TENANT_STATE_FILTERS).nullable().optional(),
  plan: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).nullable().optional(),
});
export type TenantExportFilters = { search: string | null; state: (typeof TENANT_STATE_FILTERS)[number] | null; plan: string | null };

export function parseExportFilters(body: unknown): TenantExportFilters | null {
  const parsed = exportSchema.safeParse(body ?? {});
  if (!parsed.success) return null;
  return { search: parsed.data.search || null, state: parsed.data.state ?? null, plan: parsed.data.plan ?? null };
}

const HEADERS = ['Workspace', 'Workspace id', 'Owner name', 'Owner email', 'Plan', 'Subscription state', 'Subscription status',
  'Created', 'Trial ends', 'Paid until', 'Last sign-in', 'WhatsApp numbers', 'Instagram accounts', 'Members'];

const STATE_WORDS: Record<string, string> = {
  paid: 'Paid', trial: 'Trial', past_due: 'Past due or in grace', billing_suspended: 'Suspended for non-payment', cancelled: 'Cancelled',
  free: 'Free', legacy: 'No subscription (unlimited)',
};

/** The file's rows (header first) as CSV text with a BOM and CRLF line ends. */
export function tenantsCsv(rows: PlatformTenantRow[], planNames: Map<string, string>): string {
  const lines = [HEADERS.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push([
      r.name, r.accountId, r.ownerName, r.ownerEmail, planNames.get(r.planId) ?? r.planId, STATE_WORDS[r.subscriptionState] ?? r.subscriptionState,
      r.subscriptionStatus, r.createdAt, r.trialEndsAt, r.currentPeriodEnd, r.lastSignInAt, r.whatsappNumbers, r.instagramAccounts, r.memberCount,
    ].map(csvCell).join(','));
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}

/** Every matching workspace (newest first, at most MAX_EXPORT_ROWS) and whether the cap cut it short. */
async function allRows(filters: TenantExportFilters): Promise<{ rows: PlatformTenantRow[]; truncated: boolean }> {
  const rows: PlatformTenantRow[] = [];
  let cursor: KeysetCursor | null = null;
  while (rows.length < MAX_EXPORT_ROWS) {
    const page = await platformTenants({ search: filters.search, cursor, limit: PAGE, state: filters.state, plan: filters.plan });
    for (const row of page) {
      const rest: Partial<typeof row> = { ...row };
      delete rest.cursorAt;
      rows.push(rest as PlatformTenantRow);
    }
    if (page.length < PAGE) return { rows, truncated: false };
    const last = page[page.length - 1];
    cursor = { at: last.cursorAt, id: last.accountId };
  }
  return { rows: rows.slice(0, MAX_EXPORT_ROWS), truncated: true };
}

/** 5 exports per admin per 10 minutes, on top of the console's per-request limit. */
export async function checkExportRate(admin: PlatformAdmin): Promise<void> {
  const limit = await checkRateLimit(`platform:export:${admin.userId}`, { limit: 5, windowMs: 10 * 60_000 });
  if (!limit.success) throw new AuthError('Too many exports. Try again in a few minutes.', 429, 'rate_limited');
}

export async function exportTenants(admin: PlatformAdmin, filters: TenantExportFilters, request: Request): Promise<{ csv: string; rows: number; truncated: boolean }> {
  await checkExportRate(admin);
  const [{ rows, truncated }, plans] = await Promise.all([allRows(filters), platformPlans()]);
  // Recorded before the file leaves: an export that cannot be audited is not returned.
  await recordPlatformAudit({
    adminEmail: admin.email, action: 'tenants.exported', reason: null, ipHash: hashRequestIp(request),
    detail: { rows: rows.length, truncated, state: filters.state, plan: filters.plan, search: filters.search !== null },
  });
  return { csv: tenantsCsv(rows, new Map(plans.map((p) => [p.id, p.name]))), rows: rows.length, truncated };
}
