// Which Salesforce addresses may be called, and what an id or a field name looks like (v2.1-f). Salesforce names the customer's own address
// in its sign-in answer, so that address is checked here before it is stored and before every call.

export const LOGIN_HOSTS = { production: 'login.salesforce.com', sandbox: 'test.salesforce.com' } as const;
export type SalesforceEnvironment = keyof typeof LOGIN_HOSTS;
const LOGIN: readonly string[] = Object.values(LOGIN_HOSTS);
export const isLoginHost = (host: unknown): host is string => typeof host === 'string' && LOGIN.includes(host);

const SUFFIX = '.my.salesforce.com';
/** acme, acme--uat.sandbox or acme-dev-ed.develop in front of .my.salesforce.com; nothing else. */
const INSTANCE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,3}my\.salesforce\.com$/;

export function salesforceHostAllowed(raw: string): boolean {
  const host = raw.toLowerCase();
  return isLoginHost(host) || INSTANCE.test(host);
}

/** 'https://<org>.my.salesforce.com' when that is exactly what the address is (one slash at the end is fine); null otherwise. */
export function instanceOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  // The whole text is compared, so a port, a user name, a path or a query is refused, also one the parser would drop.
  const origin = `https://${url.hostname}`;
  return INSTANCE.test(url.hostname) && raw.toLowerCase().replace(/\/$/, '') === origin ? origin : null;
}

/** What an admin sees as the account, and enough to build a link: 'acme--uat.sandbox'. */
export const orgLabel = (origin: string): string => new URL(origin).hostname.slice(0, -SUFFIX.length);
export const originOfLabel = (label: string): string | null => instanceOrigin(`https://${label}${SUFFIX}`);

export const OBJECTS = { lead: 'Lead', contact: 'Contact' } as const;
export type SalesforceObject = keyof typeof OBJECTS;
export const isSalesforceObject = (value: unknown): value is SalesforceObject => value === 'lead' || value === 'contact';

const PREFIX = { lead: '00Q', contact: '003', task: '00T', org: '00D' } as const;
/** 15 characters, or 18 with the check letters. */
export const isIdOf = (kind: keyof typeof PREFIX, value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/.test(value) && value.startsWith(PREFIX[kind]);
export const isFieldName = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(value);

/** The organisation in the `id` address of a sign-in answer (https://<host>/id/<org>/<user>), always as 15 characters. Never fetched. */
export function orgIdOf(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  const match = /^https:\/\/([A-Za-z0-9.-]+)\/id\/([A-Za-z0-9]+)\/[A-Za-z0-9]+$/.exec(raw);
  return match && salesforceHostAllowed(match[1]) && isIdOf('org', match[2]) ? match[2].slice(0, 15) : null;
}
