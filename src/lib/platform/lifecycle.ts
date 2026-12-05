// Tenant lifecycle as the platform console and the tenant see it.
//
// A platform admin suspends or reactivates a workspace (reason required) and
// may block manual agent replies (abuse). Suspension stops automatic sending
// through the shared send gates (src/lib/billing/suspension.ts); block_manual
// also refuses manual replies at the inbox send route. Neither touches inbound
// messages, opt-outs, payment webhooks or reconciliation. 'closing' belongs to
// the owner's deletion request and is never set here.

import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { platformSetLifecycle } from './db';
import type { PlatformAdmin } from '@/types/platform';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LifecycleChange {
  accountId: string;
  status: 'active' | 'admin_suspended';
  /** null (not sent): keep the current value. */
  blockManual: boolean | null;
  reason: string;
}

/** The console's lifecycle body, or null when invalid. Reason 10..1000 characters (the database repeats the check). */
export function parseLifecycleChange(body: unknown): LifecycleChange | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const keys = Object.keys(b);
  if (keys.some((k) => !['accountId', 'status', 'blockManual', 'reason'].includes(k))) return null;
  if (typeof b.accountId !== 'string' || !UUID.test(b.accountId)) return null;
  if (b.status !== 'active' && b.status !== 'admin_suspended') return null;
  if (b.blockManual !== undefined && typeof b.blockManual !== 'boolean') return null;
  if (typeof b.reason !== 'string') return null;
  const reason = b.reason.trim();
  if (reason.length < 10 || reason.length > 1000) return null;
  return { accountId: b.accountId.toLowerCase(), status: b.status, blockManual: typeof b.blockManual === 'boolean' ? b.blockManual : null, reason };
}

/** Applies the change through crm_platform_set_lifecycle (both audit trails, owners and admins notified). */
export async function changeLifecycle(admin: PlatformAdmin, change: LifecycleChange): Promise<void> {
  await platformSetLifecycle({ ...change, adminEmail: admin.email });
}

/**
 * Why manual replies are refused in this workspace, in the caller's tenant transaction: 'demo' for
 * the demo workspace (which never sends; refused as 'demo_workspace'), 'blocked' when a platform
 * admin blocked them ('workspace_manual_blocked'), else null.
 */
export async function manualReplyBlockIn(tx: TenantTransaction, accountId: string): Promise<'demo' | 'blocked' | null> {
  const rows = await tx.$queryRaw<{ is_demo: boolean | null; block_manual: boolean | null }[]>`
    SELECT (SELECT a.is_demo FROM accounts a WHERE a.id=${accountId}::uuid) AS is_demo,
      (SELECT l.block_manual FROM account_lifecycle l WHERE l.account_id=${accountId}::uuid) AS block_manual`;
  if (rows[0]?.is_demo === true) return 'demo';
  return rows[0]?.block_manual === true ? 'blocked' : null;
}

/** Whether manual replies are refused (demo workspace or blocked), in the caller's tenant transaction. */
export async function manualRepliesBlockedIn(tx: TenantTransaction, accountId: string): Promise<boolean> {
  return (await manualReplyBlockIn(tx, accountId)) !== null;
}

/** The send routes' check: 'demo' answers 403 'demo_workspace', 'blocked' 403 'workspace_manual_blocked'. */
export async function manualReplyBlock(tenant: TenantContext): Promise<'demo' | 'blocked' | null> {
  return withTenant(tenant, (tx) => manualReplyBlockIn(tx, tenant.accountId));
}
