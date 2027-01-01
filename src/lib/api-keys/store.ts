// ============================================================
// API key store — the *auth-path* data access for public API keys.
//
// Only the read side lives here, and deliberately so: it runs with
// the service-role client because a public-API caller has no cookie
// session, so RLS (which keys off `auth.uid()`) can't scope the
// lookup. The management side (list / create / revoke) runs in the
// dashboard under a real cookie session and goes through the RLS
// client *inline* in the route handlers — same pattern as
// `/api/account/invitations`. Keeping the RLS-bypassing surface tiny
// and read-only here makes it easy to audit.
//
// v3.2-c: with API_KEY_EXPIRY_ENABLED on, a renewed key is also found by
// its previous secret for 24 hours, and a key is read by id for the
// short-lived tokens that name it.
// ============================================================

import { getEntitlements } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { resolveApiKey, resolveApiKeyById, resolveApiKeyV2, type RoutedApiKey } from '@/lib/repositories/routing';
import { apiKeyExpiryEnabled } from './flag';

/** Shape of an `api_keys` row as the auth path consumes it. */
export interface ApiKeyRow {
  id: string;
  account_id: string;
  created_by: string | null;
  name: string;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
  /** Found by the secret that "Renew" replaced (v3.2-c). */
  via_previous: boolean;
  /** When that replaced secret stops working. */
  previous_key_expires_at: string | null;
}

/** Neither revoked nor expired. In JS rather than SQL so the failure modes are explicit and the index stays a simple equality lookup. */
function isLive(key: RoutedApiKey): boolean {
  return !key.revoked_at && !(key.expires_at && new Date(key.expires_at).getTime() <= Date.now());
}

function toRow(key: RoutedApiKey): ApiKeyRow {
  return { ...key, name: '', expires_at: key.expires_at?.toISOString() ?? null, revoked_at: null, via_previous: false, previous_key_expires_at: null };
}

/**
 * Look up an *active* key by its SHA-256 hash. Returns null if no
 * row matches, or if the matching row is revoked or expired — so
 * callers never have to re-check liveness. Uses the service-role
 * client (RLS-bypassing); the hash is the only credential, so this
 * is the moment that establishes the caller's account.
 */
export async function findActiveKeyByHash(
  hash: string
): Promise<ApiKeyRow | null> {
  if (!apiKeyExpiryEnabled()) {
    const data = await resolveApiKey(hash);
    return data && isLive(data) ? toRow(data) : null;
  }
  const data = await resolveApiKeyV2(hash);
  if (!data || !isLive(data)) return null;
  const until = data.previous_key_expires_at;
  if (data.via_previous && !(until && new Date(until).getTime() > Date.now())) return null;
  return { ...toRow(data), via_previous: data.via_previous, previous_key_expires_at: until?.toISOString() ?? null };
}

/** The same for the key a short-lived token names (v3.2-c). The caller has checked the token's signature. */
export async function findActiveKeyById(id: string): Promise<ApiKeyRow | null> {
  const data = await resolveApiKeyById(id);
  return data && isLive(data) ? toRow(data) : null;
}

/**
 * Per-channel team access: whether the key's creator is now a member limited to
 * some channels. Keys are workspace-level (a v1 call acts for the whole
 * workspace) and only owners and admins, who are never limited, can mint them;
 * a key minted by an admin who was later demoted and limited would otherwise
 * carry that member past their list, so such a key stops authenticating until
 * the member is unlimited again. A creator who left the workspace keeps the
 * key working, as before.
 */
export async function creatorIsChannelLimited(accountId: string, createdBy: string | null): Promise<boolean> {
  if (!createdBy) return false;
  return withTenant({ accountId, role: 'owner' }, (tx) => creatorLimitedTx(tx, accountId, createdBy), getWorkerPrisma());
}

async function creatorLimitedTx(tx: TenantTransaction, accountId: string, createdBy: string | null): Promise<boolean> {
  if (!createdBy) return false;
  const rows = await tx.$queryRaw<{ limited: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM account_memberships m
      JOIN member_channel_scopes s ON s.account_id=m.account_id AND s.user_id=m.user_id
      WHERE m.account_id=${accountId}::uuid AND m.user_id=${createdBy}::uuid AND m.role IN ('agent','viewer')) AS limited`;
  return rows[0]?.limited === true;
}

/**
 * The workspace checks every /api/v1 request needs after the key lookup, in one
 * transaction: whether the key's creator is now channel-limited (above),
 * whether the plan includes API access, and the key's access level (backlog 290).
 */
export async function keyAccountState(accountId: string, createdBy: string | null, keyId: string)
  : Promise<{ creatorLimited: boolean; apiAccess: boolean; accessLevel: string | null }> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => ({
    creatorLimited: await creatorLimitedTx(tx, accountId, createdBy),
    apiAccess: (await getEntitlements(tx, accountId)).features.api_access === true,
    accessLevel: (await tx.$queryRaw<{ access_level: string | null }[]>`
      SELECT access_level FROM api_keys WHERE account_id=${accountId}::uuid AND id=${keyId}::uuid`)[0]?.access_level ?? null,
  }), getWorkerPrisma());
}

/**
 * Fetch the account name for a resolved key, so `/api/v1/me` and any
 * future endpoint can echo it without a second round trip in the
 * route. Service-role; the key already proved account membership.
 */
export async function getAccountName(
  accountId: string
): Promise<string | null> {
  const { data, error } = await databaseAdmin({ accountId, role: 'owner' })
    .from('accounts')
    .select('name')
    .eq('id', accountId)
    .maybeSingle();
  if (error || !data) return null;
  return (data.name as string) ?? null;
}

/**
 * Best-effort `last_used_at` bump. Fire-and-forget from the auth
 * path — a failed update just means the "last used" column lags;
 * it must never fail the request the caller is actually making.
 */
export function touchLastUsed(id: string, accountId: string): void {
  void databaseAdmin({ accountId, role: 'owner' })
    .from('api_keys')
    .update({ last_used_at: new Date().toISOString() })
    .eq('id', id)
    .then(({ error }) => {
      if (error) {
        console.warn(
          '[api-keys/store] last_used_at bump failed:',
          error.message
        );
      }
    });
}
