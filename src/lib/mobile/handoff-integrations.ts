// What the phone app connects with purpose 'integration' (handoff.ts): services with a sign-in page of their own. Each one
// needs what its own start route on the website needs, and starts with that route's code; the state it signs carries the
// hand-off's id, which its callback then finishes (handoff-callback.ts).
import type { NextResponse } from 'next/server';
import { appOrigin } from '@/lib/auth/csrf';
import { areaRole, type RoleHolder } from '@/lib/auth/custom-roles';
import { ForbiddenError } from '@/lib/auth/errors';
import { requirePermission, type FeaturePermission } from '@/lib/auth/permissions';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import type { Area } from '@/lib/auth/route-areas';
import type { Feature } from '@/lib/billing/entitlements-catalogue';
import { requirePlanFeature } from '@/lib/billing/feature-gate';
import { CrmRequestError, listCrmProviders, startCrmConnect } from '@/lib/integrations/crm/connection';
import { CRM_STATE_TTL_MS, crmCookieName, crmCookiePath } from '@/lib/integrations/crm/oauth-state';
import { CRM_PROVIDER_AUTH, CRM_PROVIDER_NAMES, CRM_PROVIDERS, type CrmProvider } from '@/lib/integrations/crm/providers';
import { crmAvailable } from '@/lib/integrations/crm/registry';
import { googleSheetsConfig } from '@/lib/integrations/google-sheets/config';
import { SHEETS_OAUTH_COOKIE, SHEETS_OAUTH_COOKIE_PATH, SHEETS_STATE_TTL_MS, startSheetsConnect } from '@/lib/integrations/google-sheets/connection';
import { withTenant } from '@/lib/db/tenant';
import { allowsOrderCancel, shopifyConfig } from '@/lib/integrations/shopify/config';
import { normalizeShopDomain, startInstall, STATE_COOKIE, STATE_COOKIE_PATH, STATE_TTL_MS } from '@/lib/integrations/shopify/oauth';
import { getShopifyStore } from '@/lib/integrations/shopify/store';
import { zoomConfig } from '@/lib/meetings/config';
import { startZoomConnect, ZOOM_OAUTH_COOKIE, ZOOM_OAUTH_COOKIE_PATH, ZOOM_STATE_TTL_MS } from '@/lib/meetings/connection';
import { demoWorkspaceResponse, isDemoWorkspace } from '@/lib/platform/demo';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

/** As the app sends it. A CRM that is connected with keys has no sign-in page, so it is not here. */
export type IntegrationProvider = 'shopify' | 'google_sheets' | 'zoom' | `crm:${CrmProvider}`;
export const INTEGRATION_PROVIDERS: readonly IntegrationProvider[] = ['shopify', 'google_sheets', 'zoom',
  ...CRM_PROVIDERS.filter((name) => CRM_PROVIDER_AUTH[name] === 'oauth').map((name) => `crm:${name}` as const)];
export const isIntegrationProvider = (value: unknown): value is IntegrationProvider =>
  (INTEGRATION_PROVIDERS as readonly unknown[]).includes(value);

type Kind = 'shopify' | 'google_sheets' | 'zoom' | 'crm';
export const crmOf = (provider: IntegrationProvider): CrmProvider | null => (provider.startsWith('crm:') ? provider.slice(4) as CrmProvider : null);
const kindOf = (provider: IntegrationProvider) => (crmOf(provider) ? 'crm' : provider) as Kind;

/** Product names, the same in every language. */
export function integrationName(provider: IntegrationProvider): string {
  const crm = crmOf(provider);
  return crm ? CRM_PROVIDER_NAMES[crm] : { shopify: 'Shopify', google_sheets: 'Google Sheets', zoom: 'Zoom' }[provider as Exclude<Kind, 'crm'>];
}

/** This server has the provider's settings and switch. */
export function integrationConfigured(provider: IntegrationProvider): boolean {
  const crm = crmOf(provider);
  if (crm) return crmAvailable(crm);
  return (provider === 'shopify' ? shopifyConfig() : provider === 'zoom' ? zoomConfig() : googleSheetsConfig()) !== null;
}

interface Needs {
  /** The area of the website's own route; the member must be an admin in it, and in `also`. */
  area: Area;
  also?: Area;
  permission?: FeaturePermission;
  plan?: Feature;
}
const NEEDS: Record<Kind, Needs> = {
  shopify: { area: 'shop' },
  // Both send customers' details to the connected account.
  google_sheets: { area: 'settings', also: 'contacts' },
  crm: { area: 'settings', also: 'contacts' },
  zoom: { area: 'appointments', permission: 'integrations.meetings', plan: 'online_meetings' },
};
export const integrationNeeds = (provider: IntegrationProvider): Needs => NEEDS[kindOf(provider)];

/** The member's role for this provider; null = no access. Below admin in a second area is no access either. */
export function integrationRole(member: RoleHolder, provider: IntegrationProvider): AccountRole | null {
  const { area, also } = integrationNeeds(provider);
  const second = also ? areaRole(member, also) : 'admin';
  return second && hasMinRole(second, 'admin') ? areaRole(member, area) : null;
}

/** `role` is the member's integrationRole. */
export interface IntegrationActor { accountId: string; userId: string; sessionId: string; role: AccountRole }

/** Throws 403 unless the member is an admin for it and the feature was not taken away from the role. */
export async function requireIntegrationRights({ accountId, userId, role }: IntegrationActor, provider: IntegrationProvider): Promise<void> {
  if (!hasMinRole(role, 'admin')) throw new ForbiddenError();
  const { permission } = integrationNeeds(provider);
  if (permission) await requirePermission({ accountId, userId, role }, permission);
}

/** What the website's route refuses: rights (throws 403), the plan (throws 402). Also the demo workspace (its 403), as for every hand-off. */
export async function integrationRefusal(actor: IntegrationActor, provider: IntegrationProvider): Promise<NextResponse | null> {
  await requireIntegrationRights(actor, provider);
  const tenant = { accountId: actor.accountId, userId: actor.userId, role: actor.role };
  const { plan } = integrationNeeds(provider);
  if (plan) await requirePlanFeature(tenant, plan);
  return (await isDemoWorkspace(tenant)) ? demoWorkspaceResponse() : null;
}

const LIMIT_KEYS: Record<Kind, string> = { shopify: 'shopifyInstall', google_sheets: 'googleSheets', zoom: 'zoomConnection', crm: 'crm' };

/** Counts one start for the member, together with the website's route; the 429 after too many. */
export async function integrationLimit(actor: IntegrationActor, provider: IntegrationProvider): Promise<NextResponse | null> {
  const limit = await checkRateLimit(`${LIMIT_KEYS[kindOf(provider)]}:${actor.userId}`, RATE_LIMITS.adminAction);
  return limit.success ? null : rateLimitResponse(limit);
}

/** The stored connection of a CRM, for the choices made before its sign-in. */
export const crmSettings = async (actor: IntegrationActor, provider: CrmProvider) =>
  (await listCrmProviders(actor)).find((entry) => entry.provider === provider)?.connection?.settings ?? null;

/** What the person chose on the page, unchecked. */
export interface IntegrationFields { shop?: string; environment?: string; create_as?: string }
interface SignIn { url: string; cookie: string; name: string; path: string; ttlMs: number }

async function signIn(actor: IntegrationActor & { handoffId: string }, provider: IntegrationProvider, fields: IntegrationFields): Promise<SignIn | null> {
  const { accountId, userId, handoffId } = actor, crm = crmOf(provider);
  if (crm) {
    // Zoho signs in again with the access it has now (connectOptions in crm-card.tsx).
    const options = crm === 'salesforce' ? { environment: fields.environment, create_as: fields.create_as }
      : crm === 'zoho' && (await crmSettings(actor, crm))?.chat_link_ready ? { chat_link: true } : undefined;
    try {
      return { ...startCrmConnect(actor, crm, options, handoffId), name: crmCookieName(crm), path: crmCookiePath(crm), ttlMs: CRM_STATE_TTL_MS };
    } catch (error) {
      if (error instanceof CrmRequestError && error.code === 'invalid_request') return null;
      throw error;
    }
  }
  if (provider === 'shopify') {
    const config = shopifyConfig(), shop = normalizeShopDomain(fields.shop);
    if (!config || !shop) return null;
    // As the website's route: a connected store that may cancel orders is asked for it again, or the new approval drops it.
    const store = await withTenant({ accountId, userId, role: actor.role }, (tx) => getShopifyStore(tx, accountId));
    const askCancel = !!store && !store.uninstalled_at && store.shop_domain === shop && allowsOrderCancel(store.scopes);
    return { ...startInstall({ config, shop, origin: appOrigin(), accountId, userId, askCancel, handoffId }), name: STATE_COOKIE, path: STATE_COOKIE_PATH, ttlMs: STATE_TTL_MS };
  }
  const { authorizeUrl: url, cookie } = provider === 'zoom' ? await startZoomConnect(actor, handoffId) : startSheetsConnect(actor, handoffId);
  return { url, cookie, ...(provider === 'zoom' ? { name: ZOOM_OAUTH_COOKIE, path: ZOOM_OAUTH_COOKIE_PATH, ttlMs: ZOOM_STATE_TTL_MS }
    : { name: SHEETS_OAUTH_COOKIE, path: SHEETS_OAUTH_COOKIE_PATH, ttlMs: SHEETS_STATE_TTL_MS }) };
}

/** Starts the sign-in: the provider's address and a function that sets its state cookie. null = a field is wrong. */
export async function startIntegration(actor: IntegrationActor & { handoffId: string }, provider: IntegrationProvider,
  fields: IntegrationFields): Promise<{ url: string; setCookie: (response: NextResponse) => void } | null> {
  const started = await signIn(actor, provider, fields);
  return started && {
    url: started.url,
    setCookie: (response) => {
      response.cookies.set(started.name, started.cookie, { httpOnly: true, secure: appOrigin().startsWith('https:'),
        // The callback is a top-level navigation from the provider, which Lax allows.
        sameSite: 'lax', path: started.path, maxAge: Math.floor(started.ttlMs / 1000) });
    },
  };
}
