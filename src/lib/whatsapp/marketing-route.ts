/**
 * Meta's optimised marketing delivery (v1.4-e): marketing templates can go out through
 * `POST /{phone-number-id}/marketing_messages` instead of `/messages`, per number, when an admin chose it and
 * the number's WhatsApp Business Account is onboarded. Same payload, same message ids, same status webhooks.
 *
 * One decision function (shouldUseMarketingRoute) and one sender (sendTemplateRouted), used by campaigns and by
 * automation and flow templates inside their existing outbound intent, and by inbox, public API and campaign test sends
 * (fix-f), which claim an intent of their own only when chooseTemplateRoute picks this route. A second request, on the normal route, is
 * made only after Meta definitely refused the endpoint itself, or this template on it (nothing was sent). A timeout,
 * a 5xx or any other unclear answer is never followed by another request: the intent stays unknown for review.
 *
 * Switch off (default): no state read, no extra request, every template goes to `/messages` unchanged.
 * Docs: developers.facebook.com, Marketing Messages API for WhatsApp and the Cloud API error codes (checked
 * 2026-12-17). The refusals of one template are documented (TEMPLATE_REFUSALS). The error when the whole endpoint is
 * unavailable to an app or number is not, so isMarketingRouteRefusal is deliberately narrow.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { createNotification } from '@/lib/inbox/notify';
import { decrypt } from './encryption';
import { isTokenError, MetaApiError, sendTemplateMessage, type MetaSendResult, type SendTemplateMessageArgs } from './meta-api';
import { assertNumberConnected, getNumberConfig } from './numbers';
import { isBusinessScopedUserId } from './wa-identity';

export const MARKETING_ROUTE = 'marketing_api' as const;
/** After a refusal, this number's marketing templates use the normal route for this long. */
export const REFUSAL_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const ONBOARDED = 'ONBOARDED';
/**
 * The account has marketing on `/messages` turned off and has not accepted the Marketing Messages terms. `/messages`
 * cannot take these templates either, so there is no fallback and no pause of the route: only an alert.
 */
const TERMS_NOT_ACCEPTED = 131063;

/** Server switch: WHATSAPP_MARKETING_API_ENABLED is exactly 'true' (web and worker). */
export function marketingApiEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHATSAPP_MARKETING_API_ENABLED === 'true';
}

export interface MarketingNumberState {
  enabled: boolean;
  activitySharing: boolean;
  /** Meta's onboarding state of the number's account; null = not known. */
  status: string | null;
  refusedAt: Date | null;
}

const isMarketing = (category: string | null | undefined) => category?.toUpperCase() === 'MARKETING';

/** The one decision: does this template, to this recipient, from this number, take the marketing route? */
export function shouldUseMarketingRoute(args: {
  switchOn: boolean;
  /** The local template row's category; unknown (no local row) is never marketing. */
  category: string | null | undefined;
  recipient: string;
  number: MarketingNumberState | null;
  now: Date;
}): boolean {
  const { switchOn, category, recipient, number, now } = args;
  return switchOn
    && isMarketing(category)
    && !isBusinessScopedUserId(recipient) // Meta does not optimise these.
    && !!number?.enabled
    && number.status === ONBOARDED
    && (!number.refusedAt || now.getTime() - number.refusedAt.getTime() > REFUSAL_COOLDOWN_MS);
}

/** Temporary or rate answers: never proof that the endpoint itself is unavailable. */
const NOT_A_REFUSAL = new Set([1, 2, 4, 17, 80007]);

/**
 * Meta definitely refused the endpoint itself (not this message), so nothing was sent and the normal route may be
 * tried. Never true for a timeout, a 5xx, a throttle, a token error or any WhatsApp (13xxxx) code.
 */
export function isMarketingRouteRefusal(error: unknown): boolean {
  if (!(error instanceof MetaApiError) || isTokenError(error)) return false;
  const { httpStatus, code, subcode } = error;
  if (httpStatus < 400 || httpStatus >= 500 || httpStatus === 408 || httpStatus === 429) return false;
  if (code !== null && (NOT_A_REFUSAL.has(code) || (code >= 130000 && code < 140000))) return false;
  return httpStatus === 404
    || code === 3 || code === 10 || code === 2500
    || (code !== null && code >= 200 && code <= 299)
    || (code === 100 && subcode === 33);
}

/**
 * Meta's documented refusals of one template on this endpoint, all before sending: not a marketing template for Meta
 * (131055, 134100), still syncing after approval (134101), not available on this API (134102).
 */
const TEMPLATE_REFUSALS = new Set([131055, 134100, 134101, 134102]);

/** Meta definitely refused this template on the marketing route: nothing was sent, and the number itself is fine. */
export function isMarketingTemplateRefusal(error: unknown): boolean {
  if (!(error instanceof MetaApiError) || isTokenError(error)) return false;
  const { httpStatus, code } = error;
  return httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429
    && code !== null && TEMPLATE_REFUSALS.has(code);
}

export async function loadMarketingNumberState(accountId: string, phoneNumberId: string): Promise<MarketingNumberState | null> {
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<
    { enabled: boolean; sharing: boolean; status: string | null; refused_at: Date | null }[]
  >`SELECT marketing_api_enabled AS enabled, marketing_activity_sharing AS sharing, marketing_api_status AS status,
      marketing_api_refused_at AS refused_at
    FROM whatsapp_config WHERE account_id=${accountId}::uuid AND phone_number_id=${phoneNumberId}`, getWorkerPrisma());
  return row ? { enabled: row.enabled, activitySharing: row.sharing, status: row.status, refusedAt: row.refused_at } : null;
}

/** One campaign pass's memory (one number; one template, or two in an A/B test), so it reads the number's state once. */
export interface MarketingRouteCache {
  state?: MarketingNumberState | null;
  /** Templates Meta refused on the marketing route in this pass: their other recipients go straight to `/messages`. */
  refusedTemplates?: Set<string>;
  /** The terms alert was already tried in this pass. */
  termsAlerted?: boolean;
}

/** The first read counts: several messages of a pass can read at the same moment, and a refusal is noted on the state in use. */
function keepState(cache: MarketingRouteCache, state: MarketingNumberState | null): void {
  if (cache.state === undefined) cache.state = state;
}

/**
 * The route of a send that has no intent of its own (inbox, public API, campaign test), decided once before anything is
 * claimed or sent. False without a database read when the switch, the category or the recipient already rules it out;
 * a failed read means the normal route. Never throws.
 */
export async function chooseTemplateRoute(ctx: {
  accountId: string; phoneNumberId: string; category: string | null | undefined; recipient: string; cache?: MarketingRouteCache;
}): Promise<{ marketing: boolean; cache: MarketingRouteCache }> {
  const { category, recipient, cache = {} } = ctx;
  if (!marketingApiEnabled() || !isMarketing(category) || isBusinessScopedUserId(recipient)) return { marketing: false, cache };
  if (cache.state === undefined) {
    try {
      keepState(cache, await loadMarketingNumberState(ctx.accountId, ctx.phoneNumberId));
    } catch {
      console.warn('[marketing-route] number state not read');
      keepState(cache, null);
    }
  }
  return { marketing: shouldUseMarketingRoute({ switchOn: true, category, recipient, number: cache.state ?? null, now: new Date() }), cache };
}

const templateKey = (name: string, language: string | undefined) => `${name}:${language ?? ''}`;

/** Whether this template goes to phone numbers on the marketing route now, as sendTemplateRouted decides in this pass. */
export async function marketingRouteOpen(ctx: {
  accountId: string; phoneNumberId: string; category: string | null | undefined; templateName: string; language?: string; cache: MarketingRouteCache;
}): Promise<boolean> {
  if (ctx.cache.refusedTemplates?.has(templateKey(ctx.templateName, ctx.language))) return false;
  return (await chooseTemplateRoute({ ...ctx, recipient: '' })).marketing;
}

/**
 * Send a template on the marketing route when shouldUseMarketingRoute says so, else on the normal one. Call it inside
 * the send's outbound intent: at most one message can come out of it.
 */
export async function sendTemplateRouted(
  args: SendTemplateMessageArgs,
  ctx: { accountId: string; category: string | null | undefined; cache?: MarketingRouteCache },
): Promise<MetaSendResult> {
  if (!marketingApiEnabled() || !isMarketing(ctx.category) || isBusinessScopedUserId(args.to)) return sendTemplateMessage(args);
  const cache = ctx.cache ?? {};
  const template = templateKey(args.templateName, args.language);
  if (cache.refusedTemplates?.has(template)) return sendTemplateMessage(args);
  if (cache.state === undefined) {
    try {
      keepState(cache, await loadMarketingNumberState(ctx.accountId, args.phoneNumberId));
    } catch {
      // Nothing was sent: a failed read means the normal route, not a send that needs review.
      console.warn('[marketing-route] number state not read');
      return sendTemplateMessage(args);
    }
  }
  const state = cache.state;
  if (!state || !shouldUseMarketingRoute({ switchOn: true, category: ctx.category, recipient: args.to, number: state, now: new Date() })) {
    return sendTemplateMessage(args);
  }
  try {
    return await sendTemplateMessage({ ...args, marketing: { activitySharing: state.activitySharing } });
  } catch (error) {
    if (isMarketingTemplateRefusal(error)) {
      (cache.refusedTemplates ??= new Set()).add(template);
      console.warn('[marketing-route] template refused by Meta', { code: (error as MetaApiError).code });
    } else if (isMarketingRouteRefusal(error)) {
      state.refusedAt = new Date();
      await recordMarketingRouteRefusal(ctx.accountId, args.phoneNumberId, (error as MetaApiError).code);
    } else {
      if (error instanceof MetaApiError && error.code === TERMS_NOT_ACCEPTED && !cache.termsAlerted) {
        cache.termsAlerted = true;
        await alertMarketingTermsNeeded(ctx.accountId, args.phoneNumberId);
      }
      // Anything but a definite refusal (a timeout above all) may have been sent: never a second request.
      throw error;
    }
  }
  return sendTemplateMessage(args);
}

/** Tell owners and admins about one number, at most once per day for each kind of alert. */
async function alertAdmins(
  tx: TenantTransaction, accountId: string, number: { id: string; display_name: string | null },
  alert: { key: string; title: string; text: string },
): Promise<void> {
  const admins = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT user_id FROM account_memberships WHERE account_id=${accountId}::uuid AND role IN ('owner','admin') ORDER BY user_id`;
  await createNotification(tx, {
    accountId, userIds: admins.map(({ user_id }) => user_id), event: 'number_quality',
    title: alert.title,
    body: `${number.display_name?.trim() || 'Your WhatsApp number'}: ${alert.text}`,
    link: '/settings?tab=whatsapp',
    dedupeKey: `${alert.key}:${number.id}:${new Date().toISOString().slice(0, 10)}`,
    whatsappConfigId: number.id,
  });
}

/** Marketing messages fail until the terms are accepted (131063). The route is not paused. Best effort: never throws. */
export async function alertMarketingTermsNeeded(accountId: string, phoneNumberId: string): Promise<void> {
  console.warn('[marketing-route] marketing terms not accepted', { code: TERMS_NOT_ACCEPTED });
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string; display_name: string | null }[]>`
        SELECT id::text, display_name FROM whatsapp_config
        WHERE account_id=${accountId}::uuid AND phone_number_id=${phoneNumberId}`;
      if (!row) return;
      await alertAdmins(tx, accountId, row, {
        key: 'marketing-terms-needed',
        title: 'Marketing messages are failing',
        text: 'Meta refuses marketing messages until the Marketing Messages terms are accepted. Accept them in WhatsApp Manager, Overview, then send again.',
      });
    }, getWorkerPrisma());
  } catch {
    console.warn('[marketing-route] terms alert not stored');
  }
}

/** Remember a refusal and tell owners and admins once per 24 hours. Best effort: never throws. */
export async function recordMarketingRouteRefusal(accountId: string, phoneNumberId: string, code: number | null): Promise<void> {
  console.warn('[marketing-route] refused by Meta', { code });
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string; display_name: string | null }[]>`
        UPDATE whatsapp_config SET marketing_api_refused_at=now(), marketing_api_refused_code=${code}::integer
        WHERE account_id=${accountId}::uuid AND phone_number_id=${phoneNumberId}
          AND (marketing_api_refused_at IS NULL OR marketing_api_refused_at < now() - interval '24 hours')
        RETURNING id::text, display_name`;
      if (!row) return;
      await alertAdmins(tx, accountId, row, {
        key: 'marketing-route-refused',
        title: 'Optimised marketing delivery is paused',
        text: 'Meta refused optimised marketing delivery. Marketing messages use the normal route for 24 hours. Check that the Marketing Messages terms are accepted in WhatsApp Manager, Overview.',
      });
    }, getWorkerPrisma());
  } catch {
    console.warn('[marketing-route] refusal not recorded');
  }
}

/** Mark a stored message as sent on the marketing route. Best effort: the message is already out. */
export async function markMessageRoute(accountId: string, wamid: string): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE messages SET send_route=${MARKETING_ROUTE}
      WHERE account_id=${accountId}::uuid AND message_id=${wamid}`, getWorkerPrisma());
  } catch {
    console.warn('[marketing-route] message route not recorded');
  }
}

/** Mark a campaign as using the marketing route (at least one message). Best effort. */
export async function markBroadcastRoute(accountId: string, broadcastId: string): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE broadcasts SET send_route=${MARKETING_ROUTE}
      WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND send_route IS NULL`, getWorkerPrisma());
  } catch {
    console.warn('[marketing-route] campaign route not recorded');
  }
}

// ------------------------------------------------------------
// Number settings (run as the signed-in member, RLS applies)
// ------------------------------------------------------------

export interface MarketingRouteView {
  enabled: boolean;
  activity_sharing: boolean;
  status: string | null;
  status_checked_at: string | null;
  refused_at: string | null;
  refused_code: number | null;
  /** Whether a marketing template to a phone number takes the marketing route now. */
  active: boolean;
}

export class MarketingRouteError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = 'MarketingRouteError';
  }
}

type Member = TenantContext & { userId: string };
const t = getT('whatsappNumbers.marketingRoute');

export async function getMarketingRouteView(tx: TenantTransaction, accountId: string, configId: string): Promise<MarketingRouteView> {
  const n = await getNumberConfig(tx, accountId, configId);
  return {
    enabled: n.marketing_api_enabled,
    activity_sharing: n.marketing_activity_sharing,
    status: n.marketing_api_status,
    status_checked_at: n.marketing_api_status_at?.toISOString() ?? null,
    refused_at: n.marketing_api_refused_at?.toISOString() ?? null,
    refused_code: n.marketing_api_refused_code,
    active: shouldUseMarketingRoute({
      switchOn: marketingApiEnabled(), category: 'MARKETING', recipient: '', now: new Date(),
      number: {
        enabled: n.marketing_api_enabled, activitySharing: n.marketing_activity_sharing,
        status: n.marketing_api_status, refusedAt: n.marketing_api_refused_at,
      },
    }),
  };
}

/** Save the number's choice. Turning it on also ends the 24-hour pause after a refusal. Never calls Meta. */
export async function setMarketingRoute(
  ctx: Member, configId: string, change: { enabled?: boolean; activity_sharing?: boolean },
): Promise<MarketingRouteView> {
  return withTenant(ctx, async (tx) => {
    const number = assertNumberConnected(await getNumberConfig(tx, ctx.accountId, configId));
    const { count } = await tx.whatsapp_config.updateMany({
      where: { account_id: ctx.accountId, id: number.id },
      data: {
        ...(change.enabled !== undefined ? { marketing_api_enabled: change.enabled } : {}),
        ...(change.enabled ? { marketing_api_refused_at: null, marketing_api_refused_code: null } : {}),
        ...(change.activity_sharing !== undefined ? { marketing_activity_sharing: change.activity_sharing } : {}),
        updated_at: new Date(),
      },
    });
    if (!count) throw new MarketingRouteError('forbidden', 403, t('saveFailed')); // RLS: admins only.
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'whatsapp.marketing_route.updated',${number.id},${JSON.stringify(change)}::jsonb)`;
    return getMarketingRouteView(tx, ctx.accountId, number.id);
  });
}

/** Read Meta's onboarding state now and store it. ONBOARDED also ends the 24-hour pause after a refusal. */
export async function recheckMarketingRoute(ctx: Member, configId: string): Promise<MarketingRouteView> {
  const number = await withTenant(ctx, async (tx) => assertNumberConnected(await getNumberConfig(tx, ctx.accountId, configId)));
  // Loaded lazily: health-sync imports this module.
  const { fetchMarketingOnboardingStatus } = await import('./health-sync');
  const status = number.waba_id ? await fetchMarketingOnboardingStatus(number.waba_id, decrypt(number.access_token)) : null;
  if (!status) throw new MarketingRouteError('marketing_check_failed', 502, t('errors.checkFailed'));
  return withTenant(ctx, async (tx) => {
    const { count } = await tx.whatsapp_config.updateMany({
      where: { account_id: ctx.accountId, id: number.id, waba_id: number.waba_id },
      data: {
        marketing_api_status: status, marketing_api_status_at: new Date(),
        ...(status === ONBOARDED ? { marketing_api_refused_at: null, marketing_api_refused_code: null } : {}),
      },
    });
    if (!count) throw new MarketingRouteError('forbidden', 403, t('saveFailed'));
    return getMarketingRouteView(tx, ctx.accountId, number.id);
  });
}
