// The two Calendly calls behind "Connect Calendly": who the token belongs to, and one webhook subscription.
// The owner's personal access token is used here once and never stored, logged, returned or put in an error.
import type { ConnectionErrorCode } from './config';

const API = 'https://api.calendly.com';

export type CalendlyErrorCode = Extract<ConnectionErrorCode, `calendly_${string}`>;
export class CalendlyConnectError extends Error {
  constructor(readonly code: CalendlyErrorCode) {
    super(code);
    this.name = 'CalendlyConnectError';
  }
}

async function call(accessToken: string, path: string, body?: unknown): Promise<{ status: number; resource: Record<string, unknown> }> {
  try {
    const res = await fetch(`${API}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    });
    const payload = (await res.json().catch(() => null)) as { resource?: Record<string, unknown> } | null;
    return { status: res.status, resource: payload?.resource ?? {} };
  } catch {
    // Timeout, network, or a token no header can carry; the original error is dropped on purpose.
    throw new CalendlyConnectError('calendly_unavailable');
  }
}

function refuse(status: number): never {
  throw new CalendlyConnectError(
    status === 401 ? 'calendly_token_invalid' : status === 403 ? 'calendly_not_allowed' : status === 409 ? 'calendly_exists'
      : status === 400 ? 'calendly_url_refused' : 'calendly_unavailable');
}

/** Subscribes the whole organization, or only this member when the token is not an organization admin's (403). */
export async function createCalendlySubscription(input: { accessToken: string; callbackUrl: string; signingKey: string }):
Promise<{ scope: 'organization' | 'user'; subscriptionUri: string | null; organization: string; user: string }> {
  const me = await call(input.accessToken, '/users/me');
  if (me.status !== 200) refuse(me.status);
  const { uri: user, current_organization: organization } = me.resource;
  if (typeof user !== 'string' || typeof organization !== 'string' || user.length > 200 || organization.length > 200) refuse(502);
  const subscribe = (scope: 'organization' | 'user') => call(input.accessToken, '/webhook_subscriptions', {
    url: input.callbackUrl, events: ['invitee.created', 'invitee.canceled'], organization, scope,
    ...(scope === 'user' ? { user } : {}), signing_key: input.signingKey,
  });
  let scope: 'organization' | 'user' = 'organization';
  let made = await subscribe(scope);
  if (made.status === 403) {
    scope = 'user';
    made = await subscribe(scope);
  }
  if (made.status !== 200 && made.status !== 201) refuse(made.status);
  const uri = made.resource.uri;
  return { scope, organization, user, subscriptionUri: typeof uri === 'string' && uri.length <= 200 && uri.startsWith(`${API}/webhook_subscriptions/`) ? uri : null };
}

/** Best effort: undoes a subscription whose connection could not be saved. Never throws. */
export async function deleteCalendlySubscription(accessToken: string, subscriptionUri: string): Promise<void> {
  if (!subscriptionUri.startsWith(`${API}/webhook_subscriptions/`)) return;
  await fetch(subscriptionUri, {
    method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
}
