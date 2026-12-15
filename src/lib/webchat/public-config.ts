// V1.2 website chat (v1.2-w2): the widget gate and the public config the visitor API serves.
// A key is format-checked before any database call, resolved through resolve_web_widget (SECURITY
// DEFINER, worker only), then checked inside the workspace on the worker client: plan feature
// web_chat and not suspended. Every refusal is the same null (the routes answer a plain 404).
// The gate result is cached per process for 15 s (GET config, GET messages, POST read); POST session
// and POST messages re-check inside their own transaction. Nothing here logs.
import { requireFeature, PlanLimitError } from '@/lib/billing/entitlements';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { readInboxSettings } from '@/lib/inbox/inbox-settings';
import { isWithinWorkingHours } from '@/lib/inbox/working-hours';
import { WEBCHAT_FILE_TYPES, WEBCHAT_VISITOR_MAX } from './capabilities';
import { WEBCHAT_MAX_TEXT } from './config';
import { hostAllowed } from './page-url';
import { parsePrechatForm, publicPrechat, type PublicPrechat } from './prechat';

export { WEBCHAT_MAX_TEXT };
export const WIDGET_KEY = /^wk_[A-Za-z0-9_-]{24}$/;
export const WEBCHAT_MAX_BODY = 16384;
export const POLL_OPEN_MS = 3000;
export const POLL_CLOSED_MS = 20000;

export interface WidgetGate {
  accountId: string;
  widgetId: string;
  allowedDomains: string[];
  /** v1.2-w3: web_widgets.settings.visitor_uploads === true (off by default). */
  visitorUploads: boolean;
  /** v1.2-w4: outside the workspace's working hours when the gate was loaded (unconfigured hours = not away). */
  away: boolean;
  /** v1.2-w5: the pre-chat form and starters as a visitor sees them (the frame's server props only, not GET config). */
  prechat: PublicPrechat;
}

export const isWidgetKey = (value: unknown): value is string => typeof value === 'string' && WIDGET_KEY.test(value);

/** An enabled, non-deleted widget by public key (no tenant checks), or null. */
export async function resolveWidget(key: string): Promise<{ accountId: string; widgetId: string } | null> {
  if (!isWidgetKey(key)) return null;
  const [hit] = await getWorkerPrisma().$queryRaw<{ account_id: string; widget_id: string }[]>`
    SELECT account_id::text, widget_id::text FROM resolve_web_widget(${key})`;
  return hit ? { accountId: hit.account_id, widgetId: hit.widget_id } : null;
}

const GATE_TTL_MS = 15_000;
const GATE_MAX = 5_000;
const gateCache = new Map<string, { value: WidgetGate | null; expiresAt: number }>();

/** v1.2-w5: an admin saved this widget, so this process's next read (the Settings preview) is fresh. */
export function forgetWidgetGate(key: string): void {
  gateCache.delete(key);
}

/** Test helper: forget every cached gate. */
export function clearWidgetGateCache(): void {
  gateCache.clear();
}

async function loadGate(key: string): Promise<WidgetGate | null> {
  const widget = await resolveWidget(key);
  if (!widget) return null;
  try {
    return await withTenant({ accountId: widget.accountId, role: 'owner' }, async (tx) => {
      await requireFeature(tx, widget.accountId, 'web_chat');
      await requireSendingAllowed(tx, widget.accountId);
      const [row] = await tx.$queryRaw<{ allowed_domains: string[]; visitor_uploads: boolean | null; prechat_form: unknown }[]>`SELECT allowed_domains, prechat_form,
          (settings->>'visitor_uploads')='true' AS visitor_uploads FROM web_widgets
        WHERE account_id=${widget.accountId}::uuid AND id=${widget.widgetId}::uuid AND enabled AND deleted_at IS NULL`;
      if (!row) return null;
      const away = !isWithinWorkingHours(await readInboxSettings(tx, widget.accountId));
      return { ...widget, allowedDomains: row.allowed_domains ?? [], visitorUploads: row.visitor_uploads === true, away,
        prechat: publicPrechat(parsePrechatForm(row.prechat_form)) };
    }, getWorkerPrisma());
  } catch (error) {
    // No web_chat on the plan, or a suspended workspace (WorkspaceSuspendedError extends PlanLimitError).
    if (error instanceof PlanLimitError) return null;
    throw error;
  }
}

/** The widget behind a key when it may serve visitors, else null; cached 15 s per process (misses too). */
export async function widgetGate(key: string, now: number = Date.now()): Promise<WidgetGate | null> {
  if (!isWidgetKey(key)) return null;
  const hit = gateCache.get(key);
  if (hit && hit.expiresAt > now) return hit.value;
  const value = await loadGate(key);
  if (gateCache.size >= GATE_MAX) {
    for (const [cached, entry] of gateCache) if (entry.expiresAt <= now) gateCache.delete(cached);
    if (gateCache.size >= GATE_MAX) gateCache.delete(gateCache.keys().next().value as string);
  }
  gateCache.set(key, { value, expiresAt: now + GATE_TTL_MS });
  return value;
}

const widgetT = getT('WebchatWidget');

/**
 * Exactly what GET config returns. Later waves add their own strictly parsed fields here. v1.2-w3:
 * `uploads` (whether the visitor may attach files, and which) comes from the gate only. v1.2-w4: `away`
 * (from the gate) and the launcher labels in the deployment locale; `unread` keeps a literal {count} for
 * the loader to fill in.
 */
export function publicConfig(key: string, gate: Pick<WidgetGate, 'away' | 'visitorUploads'>) {
  return {
    key, max_message_length: WEBCHAT_MAX_TEXT, poll: { open_ms: POLL_OPEN_MS, closed_ms: POLL_CLOSED_MS },
    uploads: { enabled: gate.visitorUploads === true, max_bytes: WEBCHAT_VISITOR_MAX, types: [...WEBCHAT_FILE_TYPES] },
    away: gate.away,
    labels: {
      open: widgetT('launcherOpen'), close: widgetT('launcherClose'),
      unread: widgetT('launcherUnread', { count: '{count}' }), title: widgetT('title'),
    },
  };
}

/**
 * The request's Origin when its host is on the widget's allowed domains (for CORS), else null. A
 * non-default port is refused: frame-ancestors names default ports only, so the launcher would open
 * a frame the browser blocks.
 */
export function corsOrigin(request: Request, allowedDomains: readonly string[]): string | null {
  const origin = request.headers.get('origin');
  if (!origin || origin.length > 512) return null;
  try {
    const url = new URL(origin);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.port || url.origin !== origin) return null;
    return hostAllowed(url.hostname, allowedDomains) ? origin : null;
  } catch {
    return null;
  }
}
