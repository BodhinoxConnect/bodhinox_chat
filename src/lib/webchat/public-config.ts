// V1.2 website chat (v1.2-w2): the widget gate and the public config the visitor API serves.
// A key is format-checked before any database call, resolved through resolve_web_widget (SECURITY
// DEFINER, worker only), then checked inside the workspace on the worker client: plan feature
// web_chat and not suspended. Every refusal is the same null (the routes answer a plain 404).
// The gate result is cached per process for 15 s (GET config, GET messages, POST read); POST session
// and POST messages re-check inside their own transaction. Nothing here logs.
// v1.5-j: with WEBCHAT_AI_ENABLED on and the widget's AI replies on, the gate also carries the AI's display name and
// avatar and the page rules (server only; the session route hands the browser a matching rule's greeting and starters).
import { assertFeature, getEntitlements, PlanLimitError } from '@/lib/billing/entitlements';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { readInboxSettings } from '@/lib/inbox/inbox-settings';
import { isWithinWorkingHours } from '@/lib/inbox/working-hours';
import { parseAppearance, pickLocale, publicAppearance, type WidgetAppearance } from './appearance';
import { WEBCHAT_FILE_TYPES, WEBCHAT_VISITOR_MAX } from './capabilities';
import { aiDisplayName, type AgentRule } from './agent-rules';
import { loadAgentRulesTx } from './agent-rules-store';
import { WEBCHAT_MAX_TEXT, webchatAiEnabled, webchatPopupsEnabled } from './config';
import { parseDisplayRules, publicDisplay, type DisplayRules } from './display-rules';
import { hostAllowed } from './page-url';
import { widgetHasPopups } from './popup-codes';
import { parsePrechatForm, publicPrechat, type PublicPrechat } from './prechat';
import { widgetStrings, widgetTranslator } from './widget-strings';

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
  /** v1.2-w6: the look as stored (server only: publicAppearance picks what a visitor gets). */
  appearance: WidgetAppearance;
  /** v1.2-w6: the plan may hide the "Powered by" line. */
  unbranded: boolean;
  /** v1.2-w7: where, when and how the widget appears. Display only: nothing here or in a route enforces it. */
  displayRules: DisplayRules;
  /** v1.5-j: WEBCHAT_AI_ENABLED is on and settings.ai_replies === true; every field below is empty or null otherwise. */
  aiReplies: boolean;
  /** v1.5-j: settings.ai_display_name read through aiDisplayName (owner text: the frame renders it as plain text). */
  aiName: string | null;
  /** v1.5-j: settings.ai_avatar, a media id (lower-case uuid) the asset route may serve. */
  aiAvatar: string | null;
  /** v1.5-j: the page rules in order (server only: never sent to the browser as they are). */
  agentRules: AgentRule[];
  /** v2.2-f: WEBCHAT_POPUPS_ENABLED is on and the widget has a pop-up a page may get (the loader then fetches the pop-up script). */
  hasPopups: boolean;
}

export const isWidgetKey = (value: unknown): value is string => typeof value === 'string' && WIDGET_KEY.test(value);

/** An enabled, non-deleted widget by public key (no tenant checks), or null. */
export async function resolveWidget(key: string): Promise<{ accountId: string; widgetId: string } | null> {
  if (!isWidgetKey(key)) return null;
  const [hit] = await getWorkerPrisma().$queryRaw<{ account_id: string; widget_id: string }[]>`
    SELECT account_id::text, widget_id::text FROM resolve_web_widget(${key})`;
  return hit ? { accountId: hit.account_id, widgetId: hit.widget_id } : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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
      const entitlements = await getEntitlements(tx, widget.accountId);
      assertFeature(entitlements, 'web_chat');
      await requireSendingAllowed(tx, widget.accountId);
      const [row] = await tx.$queryRaw<{ allowed_domains: string[]; visitor_uploads: boolean | null; prechat_form: unknown; appearance: unknown;
        display_rules: unknown; ai_replies: boolean | null; ai_display_name: string | null; ai_avatar: string | null }[]>`SELECT allowed_domains,
          prechat_form, appearance, display_rules, (settings->>'visitor_uploads')='true' AS visitor_uploads,
          (settings->>'ai_replies')='true' AS ai_replies, settings->>'ai_display_name' AS ai_display_name,
          settings->>'ai_avatar' AS ai_avatar FROM web_widgets
        WHERE account_id=${widget.accountId}::uuid AND id=${widget.widgetId}::uuid AND enabled AND deleted_at IS NULL`;
      if (!row) return null;
      const away = !isWithinWorkingHours(await readInboxSettings(tx, widget.accountId));
      const aiReplies = webchatAiEnabled() && row.ai_replies === true;
      const avatar = aiReplies && typeof row.ai_avatar === 'string' && UUID.test(row.ai_avatar) ? row.ai_avatar.toLowerCase() : null;
      const ai = { aiReplies, aiName: aiReplies ? aiDisplayName(row.ai_display_name) : null, aiAvatar: avatar,
        agentRules: aiReplies ? await loadAgentRulesTx(tx, widget.accountId, widget.widgetId) : [] };
      return { ...widget, allowedDomains: row.allowed_domains ?? [], visitorUploads: row.visitor_uploads === true, away,
        prechat: publicPrechat(parsePrechatForm(row.prechat_form)), appearance: parseAppearance(row.appearance),
        unbranded: entitlements.features.web_chat_unbranded === true, displayRules: parseDisplayRules(row.display_rules), ...ai,
        hasPopups: webchatPopupsEnabled() && await widgetHasPopups(tx, widget.accountId, widget.widgetId) };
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
 * Exactly what GET config returns. Later waves add their own strictly parsed fields here. v1.2-w3:
 * `uploads` (whether the visitor may attach files, and which) comes from the gate only. v1.2-w4: `away`
 * (from the gate) and the launcher labels; `unread` keeps a literal {count} for the loader to fill in.
 * v1.2-w6: the labels are in the widget's language (fixed, or the visitor's Accept-Language), the owner's
 * header text replaces the title, and `launcher` carries its colours, icon and picture path. v1.2-w7:
 * `display` is the display rules as the loader applies them (working hours already reduced to `off_hours`). v2.2-f:
 * `popups: true` only when the widget has a pop-up; the key is absent otherwise.
 */
export async function publicConfig(key: string, gate: Pick<WidgetGate, 'away' | 'visitorUploads' | 'appearance' | 'unbranded' | 'displayRules'> & { hasPopups?: boolean },
  acceptLanguage: string | null) {
  const locale = pickLocale(acceptLanguage, gate.appearance.language);
  const look = publicAppearance(gate.appearance, { key, unbranded: gate.unbranded, locale });
  const t = widgetTranslator(locale, await widgetStrings(locale));
  return {
    key, max_message_length: WEBCHAT_MAX_TEXT, poll: { open_ms: POLL_OPEN_MS, closed_ms: POLL_CLOSED_MS },
    uploads: { enabled: gate.visitorUploads === true, max_bytes: WEBCHAT_VISITOR_MAX, types: [...WEBCHAT_FILE_TYPES] },
    away: gate.away,
    labels: {
      open: t('launcherOpen'), close: t('launcherClose'),
      unread: t('launcherUnread', { count: '{count}' }), title: look.title ?? t('title'),
      dismiss: t('teaserDismiss'),
    },
    launcher: { color: look.color, on_color: look.onColor, icon: look.launcher.icon, image: look.launcher.image },
    display: publicDisplay(gate.displayRules, { away: gate.away, teaserText: t('teaser') }),
    ...(gate.hasPopups ? { popups: true } : {}),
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
