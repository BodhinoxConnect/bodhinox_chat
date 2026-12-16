// Announcements as a workspace member sees them (the app shell's banner). Reads run as the member
// through crm_workspace_announcements(), which returns only live announcements for the plan this
// workspace resolves to that this member has not dismissed: title, body, link and whether it can be
// dismissed, nothing about other workspaces or other readers. A dismissal is stored per member and
// workspace (announcement_dismissals, RLS: own rows only) and is the only thing recorded about readers.

import { withTenant, type TenantContext } from '@/lib/db/tenant';

export interface WorkspaceAnnouncement {
  id: string;
  title: string;
  body: string | null;
  /** https only (the database refuses anything else). */
  link: string | null;
  dismissible: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function member(context: TenantContext): TenantContext & { userId: string } {
  if (!context.userId) throw new Error('Announcements need a member');
  return context as TenantContext & { userId: string };
}

export async function workspaceAnnouncements(context: TenantContext): Promise<WorkspaceAnnouncement[]> {
  const rows = await withTenant(member(context), (tx) => tx.$queryRaw<WorkspaceAnnouncement[]>`
    SELECT id::text AS id, title, body, link, dismissible FROM crm_workspace_announcements()`);
  // Defence in depth: a link is shown only when it is https.
  return rows.map((r) => ({ ...r, link: r.link && /^https:\/\//.test(r.link) ? r.link : null }));
}

/**
 * Hides an announcement for this member in this workspace. Only one the member can currently see and
 * dismiss is recorded; anything else (unknown, ended, another plan's, not dismissible) changes nothing.
 * Idempotent. Returns whether it is hidden now.
 */
export async function dismissAnnouncement(context: TenantContext, id: string): Promise<boolean> {
  const m = member(context);
  if (!UUID.test(id)) return false;
  return withTenant(m, async (tx) => {
    const inserted = await tx.$executeRaw`
      INSERT INTO announcement_dismissals(account_id, user_id, announcement_id)
      SELECT ${m.accountId}::uuid, ${m.userId}::uuid, a.id FROM crm_workspace_announcements() a
      WHERE a.id = ${id}::uuid AND a.dismissible
      ON CONFLICT DO NOTHING`;
    if (inserted) return true;
    const [row] = await tx.$queryRaw<{ hidden: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM announcement_dismissals WHERE account_id=${m.accountId}::uuid
        AND user_id=${m.userId}::uuid AND announcement_id=${id}::uuid) AS hidden`;
    return row?.hidden === true;
  });
}
