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
import { WEBCHAT_FILE_TYPES, WEBCHAT_VISITOR_MAX } from './capabilities';
import { WEBCHAT_MAX_TEXT } from './config';
import { hostAllowed } from './page-url';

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
      const [row] = await tx.$queryRaw<{ allowed_domains: string[]; visitor_uploads: boolean | null }[]>`SELECT allowed_domains,
          (settings->>'visitor_uploads')='true' AS visitor_uploads FROM web_widgets
        WHERE account_id=${widget.accountId}::uuid AND id=${widget.widgetId}::uuid AND enabled AND deleted_at IS NULL`;
      return row ? { ...widget, allowedDomains: row.allowed_domains ?? [], visitorUploads: row.visitor_uploads === true } : null;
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

/**
 * Exactly what GET config returns. Later waves add their own strictly parsed fields here.
 * v1.2-w3: `uploads` (whether the visitor may attach files, and which) comes from the gate only.
 */
export function publicConfig(key: string, gate?: Pick<WidgetGate, 'visitorUploads'>) {
  const base = { key, max_message_length: WEBCHAT_MAX_TEXT, poll: { open_ms: POLL_OPEN_MS, closed_ms: POLL_CLOSED_MS } };
  if (!gate) return base;
  return { ...base, uploads: { enabled: gate.visitorUploads === true, max_bytes: WEBCHAT_VISITOR_MAX, types: [...WEBCHAT_FILE_TYPES] } };
}

/** The request's Origin when its host is on the widget's allowed domains (for CORS), else null. */
export function corsOrigin(request: Request, allowedDomains: readonly string[]): string | null {
  const origin = request.headers.get('origin');
  if (!origin || origin.length > 512) return null;
  try {
    const url = new URL(origin);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== origin) return null;
    return hostAllowed(url.hostname, allowedDomains) ? origin : null;
  } catch {
    return null;
  }
}
