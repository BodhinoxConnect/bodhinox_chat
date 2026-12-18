// HubSpot's addresses, calls and answers (v2.1-d; checked on developers.hubspot.com on 17 Dec 2026).
import { crmFetch, parseObject, type CrmAnswer } from '../http';
import { CrmError, type CrmGrant, type CrmSession } from '../types';
import { hubspotConfig, type HubspotConfig } from './config';

export const HUBSPOT_API_VERSION = '2026-09';
const AUTHORIZE_URL = 'https://app.hubspot.com/oauth/authorize';
/** v1 of this address is deprecated. */
const TOKEN_URL = 'https://api.hubspot.com/oauth/v3/token';
const API = 'https://api.hubapi.com';
export const OBJECTS = `/crm/objects/${HUBSPOT_API_VERSION}`;
export const CONTACTS = `${OBJECTS}/contacts`;
export const PROPERTIES = `/crm/properties/${HUBSPOT_API_VERSION}/contacts`;
export const OWNERS = `/crm/owners/${HUBSPOT_API_VERSION}`;
const HOSTS = new Set(['api.hubspot.com', 'api.hubapi.com']);
/** owners.read is for v2.1-h, so that nobody has to connect again. */
export const HUBSPOT_SCOPES = ['crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.owners.read'] as const;
const REQUIRED_SCOPES = HUBSPOT_SCOPES.slice(0, 2);

export const host = { hostAllowed: (name: string) => HOSTS.has(name) };
export const isId = (value: unknown): value is string => typeof value === 'string' && /^\d{1,20}$/.test(value);
const idOf = (value: unknown): string => (typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '');

export function requireConfig(): HubspotConfig {
  const config = hubspotConfig();
  if (!config) throw new CrmError('rejected', 'not_available');
  return config;
}

export function hubspotAuthorizeUrl(input: { state: string; redirectUri: string }): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', requireConfig().clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('scope', HUBSPOT_SCOPES.join(' '));
  url.searchParams.set('state', input.state);
  return url.toString();
}

/** One call to the token address. The client secret and the tokens travel in the body only. */
export async function hubspotToken(params: { grant_type: 'authorization_code'; code: string; redirect_uri: string }
  | { grant_type: 'refresh_token'; refresh_token: string }): Promise<CrmGrant> {
  const config = requireConfig();
  const answer = await crmFetch(host, TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: config.clientId, client_secret: config.clientSecret }).toString(),
  });
  const body = parseObject(answer.body);
  if (answer.status === 429) throw new CrmError('rate_limited', 'rate_limited');
  const renewal = params.grant_type === 'refresh_token';
  if (answer.status >= 400 && answer.status < 500) {
    // A renewal disconnects the customer only when HubSpot says their sign-in is gone. Any other refusal (a wrong setting of our own app, a
    // firewall, a timeout) leaves the connection as it is. On the first exchange a refusal only fails that one attempt.
    const withdrawn = renewal ? body?.error === 'invalid_grant' || body?.status === 'BAD_REFRESH_TOKEN' : body?.error !== 'invalid_client';
    if (withdrawn) throw new CrmError('auth', 'invalid_grant');
  }
  if (answer.status < 200 || answer.status >= 300) throw new CrmError('unavailable', 'unreachable');
  const access = body?.access_token, seconds = Number(body?.expires_in), hub = idOf(body?.hub_id);
  const refresh = typeof body?.refresh_token === 'string' && body.refresh_token ? body.refresh_token : renewal ? params.refresh_token : null;
  if (!body || typeof access !== 'string' || !access || !refresh || !Number.isFinite(seconds) || seconds <= 0)
    throw new CrmError('unavailable', 'bad_answer');
  if (!isId(hub) && !(renewal && hub === '')) throw new CrmError('unavailable', 'bad_answer');
  const scopes = Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === 'string').slice(0, 100) : [];
  if (!renewal && REQUIRED_SCOPES.some((scope) => !scopes.includes(scope))) throw new CrmError('rejected', 'missing_scopes');
  return {
    credentials: { access_token: access, refresh_token: refresh }, expiresAt: new Date(Date.now() + seconds * 1000),
    externalAccountId: hub, externalLabel: hub, apiBase: null, scopes,
  };
}

/** One API call. Throws CrmError for everything but a readable 2xx and the statuses in `pass`. */
export async function hubspotCall(session: CrmSession, method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown,
  options: { pass?: number[]; maxBytes?: number } = {}): Promise<CrmAnswer & { json: Record<string, unknown> | null }> {
  const answer = await crmFetch(host, `${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${session.credentials.access_token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, options.maxBytes);
  const { status } = answer;
  const json = parseObject(answer.body);
  if (options.pass?.includes(status)) return { ...answer, json };
  if (status === 401) throw new CrmError('auth', 'unauthorized');
  if (status === 403) throw new CrmError('rejected', 'not_allowed');
  if (status === 409) throw new CrmError('rejected', 'already_exists');
  if (status === 429) throw new CrmError('rate_limited', 'rate_limited');
  if (status >= 400 && status < 500) throw new CrmError('rejected', 'rejected');
  if (status < 200 || status >= 300) throw new CrmError('unavailable', 'unreachable');
  if (!json) throw new CrmError('unavailable', 'bad_answer');
  return { ...answer, json };
}
