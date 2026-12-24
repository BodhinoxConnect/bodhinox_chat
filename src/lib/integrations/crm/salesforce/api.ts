// Salesforce's calls and answers (v2.1-f; checked on developer.salesforce.com on 18 Dec 2026). Salesforce explains a refusal in `message`,
// which can repeat a customer's details: only its error code is read, and nothing here logs.
import { crmFetch, parseObject } from '../http';
import { CrmError, type CrmErrorKind, type CrmGrant, type CrmSession } from '../types';
import { requireSalesforceConfig, SALESFORCE_API_VERSION } from './config';
import { instanceOrigin, isLoginHost, LOGIN_HOSTS, orgIdOf, orgLabel, salesforceHostAllowed, type SalesforceEnvironment } from './hosts';

export const host = { hostAllowed: salesforceHostAllowed };
export type Json = Record<string, unknown>;
export const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Sign-in

const SCOPES = 'api refresh_token';
/** The answer does not say how long a token lasts. An organisation with shorter sessions answers 401, and the framework renews then. */
const TOKEN_LIFE_MS = 60 * 60_000;
/** The customer's sign-in is gone. Any other refusal (a wrong setting of our own app) must not disconnect anybody. */
const WITHDRAWN: readonly unknown[] = ['invalid_grant', 'inactive_user', 'inactive_org'];

export function salesforceAuthorizeUrl(input: { state: string; codeChallenge: string; redirectUri: string; environment: SalesforceEnvironment }): string {
  return `https://${LOGIN_HOSTS[input.environment]}/services/oauth2/authorize?${new URLSearchParams({
    response_type: 'code', client_id: requireSalesforceConfig().clientId, redirect_uri: input.redirectUri, scope: SCOPES, state: input.state,
    code_challenge: input.codeChallenge, code_challenge_method: 'S256',
  })}`;
}

/** One call to the token address. The code, its verifier, the client secret and the tokens travel in the body only. */
export async function salesforceToken(loginHost: string, params:
  { grant_type: 'authorization_code'; code: string; redirect_uri: string; code_verifier: string } | { grant_type: 'refresh_token'; refresh_token: string },
): Promise<CrmGrant> {
  const { clientId, clientSecret } = requireSalesforceConfig();
  if (!isLoginHost(loginHost)) throw new CrmError('blocked', 'host_not_allowed');
  const answer = await crmFetch(host, `https://${loginHost}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: clientId, client_secret: clientSecret }).toString(),
  });
  const body = parseObject(answer.body);
  const renewal = params.grant_type === 'refresh_token';
  if (answer.status === 429) throw new CrmError('rate_limited', 'rate_limited');
  if ((answer.status === 400 || answer.status === 401) && WITHDRAWN.includes(body?.error)) throw new CrmError('auth', 'invalid_grant');
  if (answer.status < 200 || answer.status >= 300) throw new CrmError('unavailable', 'unreachable');
  if (!body || typeof body.access_token !== 'string' || !body.access_token) throw new CrmError('unavailable', 'bad_answer');
  const apiBase = instanceOrigin(body.instance_url);
  if (!apiBase) throw new CrmError('blocked', 'host_not_allowed');
  const org = orgIdOf(body.id);
  if (!org && !(renewal && body.id === undefined)) throw new CrmError('unavailable', 'bad_answer');
  // A renewal can give a new refresh token and end the old one; the framework stores it in the same transaction, under its lock.
  const refresh = typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : renewal ? params.refresh_token : null;
  if (!refresh) throw new CrmError('rejected', 'no_refresh_token');
  const scopes = typeof body.scope === 'string' ? body.scope.split(/\s+/).filter(Boolean).slice(0, 100) : [];
  if (!renewal && scopes.length && !scopes.includes('api') && !scopes.includes('full')) throw new CrmError('rejected', 'missing_scopes');
  return {
    credentials: { access_token: body.access_token, refresh_token: refresh, login_host: loginHost }, expiresAt: new Date(Date.now() + TOKEN_LIFE_MS),
    externalAccountId: org ?? '', externalLabel: orgLabel(apiBase), apiBase, scopes,
  };
}

// ---------------------------------------------------------------------------
// Calls

const REFUSALS: Record<string, [CrmErrorKind, string]> = {
  REQUEST_LIMIT_EXCEEDED: ['rate_limited', 'rate_limited'], UNABLE_TO_LOCK_ROW: ['rate_limited', 'rate_limited'],
  API_DISABLED_FOR_ORG: ['rejected', 'api_disabled'], API_CURRENTLY_DISABLED: ['rejected', 'api_disabled'],
  DUPLICATES_DETECTED: ['rejected', 'already_exists'], DUPLICATE_VALUE: ['rejected', 'already_exists'],
  INSUFFICIENT_ACCESS: ['rejected', 'not_allowed'], INSUFFICIENT_ACCESS_OR_READONLY: ['rejected', 'not_allowed'],
  INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY: ['rejected', 'not_allowed'],
  REQUIRED_FIELD_MISSING: ['rejected', 'missing_required_field'], FIELD_CUSTOM_VALIDATION_EXCEPTION: ['rejected', 'validation_rule'],
  INVALID_FIELD: ['rejected', 'field_not_found'], INVALID_FIELD_FOR_INSERT_UPDATE: ['rejected', 'field_not_found'],
  INVALID_TYPE: ['rejected', 'field_not_found'],
  STRING_TOO_LONG: ['rejected', 'invalid_value'], INVALID_EMAIL_ADDRESS: ['rejected', 'invalid_value'], JSON_PARSER_ERROR: ['rejected', 'invalid_value'],
  INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST: ['rejected', 'invalid_value'], ENTITY_IS_DELETED: ['rejected', 'record_not_found'],
};

/** Salesforce answers a refusal with [{ errorCode, message }]. */
function errorCodeOf(body: string): string {
  let raw: unknown;
  try { raw = JSON.parse(body); } catch { return ''; }
  const first: unknown = Array.isArray(raw) ? raw[0] : raw;
  return isObject(first) && typeof first.errorCode === 'string' ? first.errorCode : '';
}

/**
 * One API call at the customer's own address; `path` starts after the version. Throws CrmError for everything but a readable 2xx. A 5xx, a 408
 * and a 420 say nothing about whether a write happened.
 */
export async function salesforceCall(session: Pick<CrmSession, 'credentials' | 'apiBase'>, method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown,
  maxBytes?: number): Promise<Json> {
  const origin = instanceOrigin(session.apiBase);
  if (!origin) throw new CrmError('blocked', 'host_not_allowed');
  const { status, body: text } = await crmFetch(host, `${origin}/services/data/${SALESFORCE_API_VERSION}${path}`, {
    method,
    headers: { Authorization: `Bearer ${session.credentials.access_token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, maxBytes);
  if (status >= 400 && status < 500 && status !== 408 && status !== 420) {
    if (status === 401) throw new CrmError('auth', 'unauthorized');
    const code = errorCodeOf(text);
    if (Object.hasOwn(REFUSALS, code)) throw new CrmError(...REFUSALS[code]);
    if (status === 429) throw new CrmError('rate_limited', 'rate_limited');
    if (status === 403) throw new CrmError('rejected', 'not_allowed');
    throw new CrmError('rejected', status === 404 ? 'record_not_found' : 'rejected');
  }
  if (status < 200 || status >= 300) throw new CrmError('unavailable', 'unreachable');
  // A PATCH that worked answers 204 with no body (v2.1-k).
  if (status === 204 && method === 'PATCH') return {};
  const json = parseObject(text);
  if (!json) throw new CrmError('unavailable', 'bad_answer');
  return json;
}
