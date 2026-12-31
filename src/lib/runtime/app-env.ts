/**
 * Which environment this process runs in (v1.1-a). APP_ENV unset, empty or `production` = production;
 * any other value = staging, so a typo fails closed (guards on). Every staging guard is a no-op in
 * production. Pure: no imports, safe in the proxy, the root layout and the Prisma setup.
 *
 * STAGING_ALLOWED_RECIPIENTS: comma list of who staging may send to. Digits (with +, spaces, dashes)
 * = phone; contains `@` = email; leading `@` = a whole email domain; `ig:<id>` = an Instagram user id;
 * `ig:comments` = allow comment replies; anything else = exact match (e.g. a WhatsApp BSUID).
 * Empty = staging refuses every send.
 *
 * PRODUCTION_DATABASE_HOSTS: comma list of `host` or `host:port`. Staging refuses to build a database
 * URL that points at one of them, and refuses to start when the list is unset.
 */
type Env = Record<string, string | undefined>;

export type AppEnv = 'production' | 'staging';

export function appEnv(env: Env = process.env): AppEnv {
  const value = env.APP_ENV?.trim() ?? '';
  return value === '' || value === 'production' ? 'production' : 'staging';
}

export function isStaging(env: Env = process.env): boolean {
  return appEnv(env) === 'staging';
}

export interface StagingRecipients {
  phones: Set<string>;
  emails: Set<string>;
  domains: Set<string>;
  instagram: Set<string>;
  messenger: Set<string>;
  exact: Set<string>;
  instagramComments: boolean;
}

const PHONE = /^\+?[\d\s().-]+$/;

export function stagingAllowedRecipients(env: Env = process.env): StagingRecipients {
  const out: StagingRecipients = { phones: new Set(), emails: new Set(), domains: new Set(), instagram: new Set(), messenger: new Set(), exact: new Set(), instagramComments: false };
  for (const raw of (env.STAGING_ALLOWED_RECIPIENTS ?? '').split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const lower = item.toLowerCase();
    if (lower === 'ig:comments') out.instagramComments = true;
    else if (lower.startsWith('ig:')) { const id = item.slice(3).trim(); if (id) out.instagram.add(id); }
    else if (lower.startsWith('msgr:')) { const id = item.slice(5).trim(); if (id) out.messenger.add(id); }
    else if (item.startsWith('@')) { const domain = lower.slice(1); if (domain) out.domains.add(domain); }
    else if (item.includes('@')) out.emails.add(lower);
    else if (PHONE.test(item) && /\d/.test(item)) out.phones.add(item.replace(/\D/g, ''));
    else out.exact.add(item);
  }
  return out;
}

/** Throws when staging is about to use a production database host. Never puts the host in the message. */
export function assertEnvironmentDatabaseUrl(key: string, url: URL, env: Env = process.env): void {
  if (!isStaging(env)) return;
  const hosts = (env.PRODUCTION_DATABASE_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!hosts.length) throw new Error('PRODUCTION_DATABASE_HOSTS must be set when APP_ENV is staging');
  const host = url.hostname.toLowerCase();
  const withPort = `${host}:${url.port || '5432'}`;
  if (hosts.includes(host) || hosts.includes(withPort)) throw new Error(`${key} points at a production database host`);
}
