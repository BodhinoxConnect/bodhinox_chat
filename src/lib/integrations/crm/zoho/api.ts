// Zoho CRM's calls and answers (v2.1-e; checked against Zoho's documents on 18 Dec 2026). Addresses are built from the data-centre table only.
// A CrmError here holds our own fixed words; Zoho's text, an address, a token or a person's details never leave this file.
import { crmFetch, parseObject } from '../http';
import { CrmError, type CrmGrant, type CrmSession } from '../types';
import { dataCentre, requireZohoConfig, zohoHostAllowed, ZOHO_API_VERSION, ZOHO_DATA_CENTRES, ZOHO_SCOPES, ZOHO_UPDATE_SCOPES, type ZohoDataCentre } from './config';

export const host = { hostAllowed: zohoHostAllowed };
/** Lead and contact lists carry more than we ask for, and the field list is larger still. */
const MAX_BYTES = 1024 * 1024;

type Json = Record<string, unknown>;
export const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
/** Text only: a record id does not fit a JavaScript number. */
export const isId = (value: unknown): value is string => typeof value === 'string' && /^\d{1,30}$/.test(value);

/** Our names for the two kinds of record (crm_record_links takes lower case only) and Zoho's. */
const MODULES = { leads: 'Leads', contacts: 'Contacts' } as const;
export type ZohoObject = keyof typeof MODULES;
export const moduleOf = (object: string): (typeof MODULES)[ZohoObject] | null => (Object.hasOwn(MODULES, object) ? MODULES[object as ZohoObject] : null);

// ---------------------------------------------------------------------------
// Sign-in

/**
 * Zoho moves the person to their own data centre from here. prompt=consent: without it Zoho gives a refresh token the first time only, and a
 * reconnect would fail.
 */
/** The access asked for: ZOHO_SCOPES, plus ZOHO_UPDATE_SCOPES only on a sign-in for the chat-link field (v2.1-k). */
export const zohoAskedScopes = (chatLink: boolean): string[] => [...ZOHO_SCOPES, ...(chatLink ? ZOHO_UPDATE_SCOPES : [])];

export function zohoAuthorizeUrl(input: { state: string; redirectUri: string; options?: Record<string, string> }): string {
  const url = new URL(`${ZOHO_DATA_CENTRES[0].accounts}/oauth/v2/auth`);
  for (const [key, value] of Object.entries({
    client_id: requireZohoConfig().clientId, response_type: 'code', redirect_uri: input.redirectUri,
    scope: zohoAskedScopes(input.options?.chat_link === '1').join(','),
    access_type: 'offline', prompt: 'consent', state: input.state,
  })) url.searchParams.set(key, value);
  return url.toString();
}

/** granted: the scopes the answer lists, lower case; null when it lists none. */
interface Token { access: string; refresh: string | null; expiresAt: Date; granted: Set<string> | null }

/** One call to the token address of a data centre. The client secret, the code and the tokens travel in the body only. */
async function token(dc: ZohoDataCentre, params: { grant_type: 'authorization_code'; code: string; redirect_uri: string }
  | { grant_type: 'refresh_token'; refresh_token: string }): Promise<Token> {
  const config = requireZohoConfig();
  const answer = await crmFetch(host, `${dc.accounts}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: config.clientId, client_secret: config.clientSecret }).toString(),
  });
  const body = parseObject(answer.body);
  if (answer.status === 429) throw new CrmError('rate_limited', 'rate_limited');
  if (answer.status >= 500) throw new CrmError('unavailable', 'unreachable');
  // Zoho sends errors with a 200 too, so `error` comes before the status.
  if (typeof body?.error === 'string') {
    const error = body.error.toLowerCase().replace(/\s+/g, '_');
    const withdrawn = error === 'invalid_code' || error === 'invalid_grant';
    if (withdrawn) throw params.grant_type === 'refresh_token' ? new CrmError('auth', 'invalid_grant') : new CrmError('rejected', 'invalid_code');
    // Ten access tokens per refresh token in ten minutes.
    if (error === 'access_denied' || error.includes('too_many')) throw new CrmError('rate_limited', 'rate_limited');
    // invalid_client and the like are our own settings: one wrong value must not mark every customer's connection as broken.
    throw new CrmError('unavailable', 'client_rejected');
  }
  if (answer.status < 200 || answer.status >= 300) throw new CrmError('unavailable', 'unreachable');
  const seconds = Number(body?.expires_in);
  if (!body || typeof body.access_token !== 'string' || !body.access_token || !Number.isFinite(seconds) || seconds <= 0)
    throw new CrmError('unavailable', 'bad_answer');
  // Only ever compared with the table, never used. This also refuses Zoho's sandbox and developer organisations.
  if (body.api_domain !== undefined && body.api_domain !== dc.api) throw new CrmError('blocked', 'unexpected_host');
  const granted = typeof body.scope === 'string' && body.scope ? new Set(body.scope.toLowerCase().split(/[\s,]+/)) : null;
  if (granted && ZOHO_SCOPES.some((scope) => !granted.has(scope.toLowerCase()))) throw new CrmError('rejected', 'missing_scopes');
  return {
    access: body.access_token, refresh: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
    expiresAt: new Date(Date.now() + seconds * 1000), granted,
  };
}

/** The account is '<data centre>:<organisation>': unique across data centres, and enough to build a record's link. */
const grantOf = (dc: ZohoDataCentre, issued: Token, refresh: string, org: { id: string; name: string }, scopes: string[] = [...ZOHO_SCOPES]): CrmGrant => ({
  credentials: { access_token: issued.access, refresh_token: refresh, dc: dc.code, org_id: org.id, org_name: org.name },
  expiresAt: issued.expiresAt, externalAccountId: `${dc.code}:${org.id}`, externalLabel: org.name || org.id, apiBase: dc.api, scopes,
});

/**
 * chatLink: the sign-in asked for ZOHO_UPDATE_SCOPES (v2.1-k). They are stored only when asked for and not missing from the answer (an
 * answer that lists no scopes gives what was asked); the chat-link field needs them stored.
 */
export async function zohoExchange(dc: ZohoDataCentre, code: string, redirectUri: string, chatLink = false): Promise<CrmGrant> {
  const issued = await token(dc, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  if (!issued.refresh) throw new CrmError('rejected', 'no_refresh_token');
  const { json } = await zohoCall({ credentials: { access_token: issued.access, dc: dc.code } }, 'GET', '/org').catch((error: unknown) => {
    throw error instanceof CrmError && error.code === 'not_allowed' ? new CrmError('rejected', 'missing_scopes') : error;
  });
  const org: unknown = Array.isArray(json?.org) ? json.org[0] : null;
  if (!isObject(org) || !isId(org.zgid)) throw new CrmError('unavailable', 'bad_answer');
  const name = typeof org.company_name === 'string' ? [...org.company_name.trim()].slice(0, 200).join('') : '';
  const update = chatLink && ZOHO_UPDATE_SCOPES.every((scope) => !issued.granted || issued.granted.has(scope.toLowerCase()));
  return grantOf(dc, issued, issued.refresh, { id: org.zgid, name }, zohoAskedScopes(update));
}

/** Zoho keeps the same refresh token, so the rest of the sign-in comes from what is stored. */
export async function zohoRefresh(stored: Record<string, string>): Promise<CrmGrant> {
  const dc = dataCentre(stored.dc);
  const issued = await token(dc, { grant_type: 'refresh_token', refresh_token: stored.refresh_token });
  return grantOf(dc, issued, issued.refresh ?? stored.refresh_token, { id: stored.org_id, name: stored.org_name ?? '' });
}

// ---------------------------------------------------------------------------
// Calls

const refusal = (status: number, code: unknown): CrmError | null => {
  // A new token does not add access, so this is not 'auth'.
  if (code === 'OAUTH_SCOPE_MISMATCH' || code === 'NO_PERMISSION') return new CrmError('rejected', 'not_allowed');
  if (status === 401 || code === 'INVALID_TOKEN' || code === 'AUTHENTICATION_FAILURE') return new CrmError('auth', 'unauthorized');
  if (status === 403) return new CrmError('rejected', 'not_allowed');
  if (status === 429 || code === 'TOO_MANY_REQUESTS') return new CrmError('rate_limited', 'rate_limited');
  return null;
};

export interface ZohoAnswer { status: number; json: Json | null }

/**
 * One API call. Throws CrmError for everything but a readable 2xx, a 204 (json is null) and the statuses in `pass`.
 * A 5xx and a 408 say nothing about whether a write happened.
 */
export async function zohoCall(session: Pick<CrmSession, 'credentials'>, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown,
  pass: readonly number[] = []): Promise<ZohoAnswer> {
  const { access_token: accessToken, dc } = session.credentials;
  const answer = await crmFetch(host, `${dataCentre(dc).api}/crm/${ZOHO_API_VERSION}${path}`, {
    method,
    headers: { Authorization: `Zoho-oauthtoken ${accessToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, MAX_BYTES);
  const { status } = answer;
  const json = parseObject(answer.body);
  if (status === 204) return { status, json: null };
  if (status >= 400 && status < 500 && status !== 408) {
    const refused = refusal(status, json?.code);
    if (refused) throw refused;
    if (pass.includes(status)) return { status, json };
    throw new CrmError('rejected', 'rejected');
  }
  if (status < 200 || status >= 300) throw new CrmError('unavailable', 'unreachable');
  if (!json) throw new CrmError('unavailable', 'bad_answer');
  return { status, json };
}

/** The records of a read; none for a 204. */
export function rowsOf({ status, json }: ZohoAnswer, key = 'data'): Json[] {
  if (status === 204) return [];
  const rows = json?.[key];
  if (!Array.isArray(rows)) throw new CrmError('unavailable', 'bad_answer');
  return rows.filter(isObject);
}

const REFUSED_VALUES: Record<string, string> = {
  DUPLICATE_DATA: 'already_exists', MANDATORY_NOT_FOUND: 'missing_required_field', INVALID_DATA: 'invalid_value',
};

/**
 * Adds one record and returns its id. Zoho answers per record, and a refusal can come with a 2xx. Only a result that says 'error' is a
 * refusal; any other answer without an id means we cannot tell whether the record is there, and nothing may send it again.
 */
export async function zohoInsert(session: CrmSession, path: string, record: Json): Promise<string> {
  const { status, json } = await zohoCall(session, 'POST', path, { data: [record] }, [400, 404, 409, 413, 422]);
  const result: unknown = Array.isArray(json?.data) ? json.data[0] : null;
  if (isObject(result) && result.status === 'success' && isObject(result.details) && isId(result.details.id)) return result.details.id;
  if (isObject(result) && result.status === 'error' && result.code !== 'INTERNAL_ERROR') {
    const code = typeof result.code === 'string' ? result.code : '';
    throw refusal(0, code) ?? new CrmError('rejected', Object.hasOwn(REFUSED_VALUES, code) ? REFUSED_VALUES[code] : 'rejected');
  }
  // A 4xx for the whole call: nothing was added.
  if (status >= 400) throw new CrmError('rejected', 'rejected');
  throw new CrmError('unavailable', 'bad_answer');
}

/**
 * v2.1-k. Changes one record, read like zohoInsert: only 'success' passes, only 'error' is a refusal, and anything else is unclear.
 * trigger [] (no workflow, approval or blueprint runs on our change) is from Zoho's guide and unconfirmed on a live account.
 */
export async function zohoUpdate(session: CrmSession, path: string, record: Json): Promise<void> {
  const { status, json } = await zohoCall(session, 'PUT', path, { data: [record], trigger: [] }, [400, 404, 409, 413, 422]);
  const result: unknown = Array.isArray(json?.data) ? json.data[0] : null;
  if (isObject(result) && result.status === 'success') return;
  if (isObject(result) && result.status === 'error' && result.code !== 'INTERNAL_ERROR') {
    const code = typeof result.code === 'string' ? result.code : '';
    throw refusal(0, code) ?? new CrmError('rejected', Object.hasOwn(REFUSED_VALUES, code) ? REFUSED_VALUES[code] : 'rejected');
  }
  if (status >= 400) throw new CrmError('rejected', 'rejected');
  throw new CrmError('unavailable', 'bad_answer');
}
