// V1.2 website chat (v1.2-w4): Settings › Website chat › "Check the installation". Read-only: the
// widget's state plus the newest visit that opened the chat (web_chat_sessions, written by POST
// session from the frame) and the visits started in the last 24 hours. No server-side fetch of the
// customer's site (no SSRF surface); no IP, visitor id or token hash is returned.
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { getWidget } from './widgets';

export interface InstallCheck {
  enabled: boolean;
  has_domains: boolean;
  seen: boolean;
  last_seen_at: string | null;
  host: string | null;
  sessions_24h: number;
}

function hostOf(pageUrl: string | null): string | null {
  if (!pageUrl) return null;
  try {
    return new URL(pageUrl).hostname || null;
  } catch {
    return null;
  }
}

/** The install check of one live widget of this workspace; WebchatError not_found otherwise. */
export async function getInstallCheck(tx: TenantTransaction, accountId: string, widgetId: string): Promise<InstallCheck> {
  const widget = await getWidget(tx, accountId, widgetId);
  // Newest visit by started_at (web_chat_sessions_started_idx); a visit is reused for at most 30 minutes.
  const [last] = await tx.$queryRaw<{ last_seen_at: Date; page_url: string | null }[]>(Prisma.sql`
    SELECT last_seen_at, page_url FROM web_chat_sessions
    WHERE account_id=${accountId}::uuid AND web_widget_id=${widgetId}::uuid ORDER BY started_at DESC LIMIT 1`);
  const [count] = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM web_chat_sessions
    WHERE account_id=${accountId}::uuid AND web_widget_id=${widgetId}::uuid AND started_at > now() - interval '24 hours'`);
  return {
    enabled: widget.enabled,
    has_domains: widget.allowed_domains.length > 0,
    seen: Boolean(last),
    last_seen_at: last ? new Date(last.last_seen_at).toISOString() : null,
    host: hostOf(last?.page_url ?? null),
    sessions_24h: count?.n ?? 0,
  };
}
