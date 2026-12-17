import { getAuthPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { AuthError } from './errors';
import { IP_ALLOWLIST_CACHE_MS, ipAllowlistEnabled } from './ip-allowlist-config';
import { rangeMatcher } from './ip-ranges';
import type { AuthTransaction } from './service';

/**
 * v1.4-s: a workspace's allowed addresses (account_ip_allowlist), checked at sign-in, workspace switch, token refresh
 * and on every signed-in request. Refused means "not signed in here": the session is not ended and works again from an
 * allowed address. With a list in force an unknown address is refused and a database error throws; neither lets
 * anyone in. Public pages, webhooks and incoming hooks have no staff session and are never checked.
 */
export class IpNotAllowedError extends AuthError {
  constructor() {
    super('This workspace can only be opened from approved IP addresses.', 403, 'ip_not_allowed');
  }
}

export interface IpPolicy {
  allows(ip: string | null): boolean;
  applyToApiKeys: boolean;
}
export interface IpEntry {
  range: string;
  label: string;
}
export interface IpAllowlist {
  enabled: boolean;
  applyToApiKeys: boolean;
  entries: IpEntry[];
}
type Row = { enabled: boolean; apply_to_api_keys: boolean; entries: unknown };

const entriesOf = (value: unknown): IpEntry[] =>
  (Array.isArray(value) ? value : []).flatMap((entry: Partial<IpEntry> | null) =>
    typeof entry?.range === 'string' ? [{ range: entry.range, label: typeof entry.label === 'string' ? entry.label : '' }] : []);
const matcherOf = (entries: unknown) => rangeMatcher(entriesOf(entries).map((entry) => entry.range));

const CACHE_MAX = 5_000;
const cache = new Map<string, { policy: IpPolicy | null; until: number }>();
const loading = new Map<string, Promise<IpPolicy | null>>();
/** Raised by every change, so a read that began before it never fills the cache with the old list. */
let changes = 0;

/** The list in force, null for none. At most a minute old; one query per workspace and process at a time. */
async function ipPolicy(accountId: string): Promise<IpPolicy | null> {
  const hit = cache.get(accountId);
  if (hit && hit.until > Date.now()) return hit.policy;
  const running = loading.get(accountId);
  if (running) return running;
  const seen = changes;
  const load = (async () => {
    const [row] = await getAuthPrisma().$queryRaw<Row[]>`
      SELECT enabled,apply_to_api_keys,entries FROM account_ip_allowlist WHERE account_id=${accountId}::uuid AND enabled`;
    const policy = row ? { allows: matcherOf(row.entries), applyToApiKeys: row.apply_to_api_keys } : null;
    if (seen === changes) {
      cache.delete(accountId);
      cache.set(accountId, { policy, until: Date.now() + IP_ALLOWLIST_CACHE_MS });
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
    }
    return policy;
  })().finally(() => {
    if (loading.get(accountId) === load) loading.delete(accountId);
  });
  loading.set(accountId, load);
  return load;
}

/** Whether a signed-in request from `ip` may act in the workspace. No query while the switch is off. */
export async function ipAllowedForSession(accountId: string, ip: string | null): Promise<boolean> {
  if (!ipAllowlistEnabled()) return true;
  const policy = await ipPolicy(accountId);
  return !policy || policy.allows(ip);
}
/** The same for an API key, which the list covers only when the owner chose that. */
export async function ipAllowedForApiKey(accountId: string, ip: string | null): Promise<boolean> {
  if (!ipAllowlistEnabled()) return true;
  const policy = await ipPolicy(accountId);
  return !policy?.applyToApiKeys || policy.allows(ip);
}

/** Of these workspaces, the ones that refuse `ip`. Read fresh in the caller's transaction, never from the cache. */
export async function accountsRefusingIp(
  tx: Pick<AuthTransaction, '$queryRaw'>,
  accountIds: string[],
  ip: string | null
): Promise<Set<string>> {
  if (!ipAllowlistEnabled() || !accountIds.length) return new Set();
  const rows = await tx.$queryRaw<{ account_id: string; entries: unknown }[]>`
    SELECT account_id,entries FROM account_ip_allowlist WHERE account_id=ANY(${accountIds}::uuid[]) AND enabled`;
  return new Set(rows.filter((row) => !matcherOf(row.entries)(ip)).map((row) => row.account_id));
}

/** After a change in this process; other processes follow within IP_ALLOWLIST_CACHE_MS. */
export function forgetIpAllowlist(accountId: string): void {
  changes++;
  cache.delete(accountId);
  loading.delete(accountId);
}
/** Test hook. */
export function clearIpAllowlistForTests(): void {
  changes++;
  cache.clear();
  loading.clear();
}

export async function loadIpAllowlist(tenant: TenantContext): Promise<IpAllowlist> {
  const [row] = await withTenant(tenant, (tx) => tx.$queryRaw<Row[]>`
    SELECT enabled,apply_to_api_keys,entries FROM account_ip_allowlist WHERE account_id=${tenant.accountId}::uuid`);
  return { enabled: row?.enabled === true, applyToApiKeys: row?.apply_to_api_keys === true, entries: entriesOf(row?.entries) };
}

/** Owner only (the row policy refuses anyone else). One audit row with counts, never the addresses. */
export async function saveIpAllowlist(tenant: TenantContext, next: IpAllowlist): Promise<void> {
  await withTenant(tenant, async (tx) => {
    const [current] = await tx.$queryRaw<Row[]>`
      SELECT enabled,apply_to_api_keys,entries FROM account_ip_allowlist WHERE account_id=${tenant.accountId}::uuid FOR UPDATE`;
    const before = new Set(entriesOf(current?.entries).map((entry) => entry.range));
    const after = new Set(next.entries.map((entry) => entry.range));
    await tx.$executeRaw`INSERT INTO account_ip_allowlist(account_id,enabled,apply_to_api_keys,entries,updated_by)
      VALUES(${tenant.accountId}::uuid,${next.enabled},${next.applyToApiKeys},${JSON.stringify(next.entries)}::jsonb,${tenant.userId ?? null}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET enabled=EXCLUDED.enabled,apply_to_api_keys=EXCLUDED.apply_to_api_keys,
        entries=EXCLUDED.entries,updated_by=EXCLUDED.updated_by,updated_at=NOW()`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${tenant.accountId}::uuid,${tenant.userId ?? null}::uuid,'account.ip_allowlist_updated',${tenant.accountId},
        ${JSON.stringify({
          enabled: next.enabled,
          apply_to_api_keys: next.applyToApiKeys,
          entries: after.size,
          added: [...after].filter((range) => !before.has(range)).length,
          removed: [...before].filter((range) => !after.has(range)).length,
        })}::jsonb)`;
  });
  forgetIpAllowlist(tenant.accountId);
}
